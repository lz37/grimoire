#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};

struct Worker {
  child: Child,
  stdin: ChildStdin,
  stdout: BufReader<ChildStdout>,
  released: Vec<u64>,
}

impl Worker {
  fn start(memory_mib: usize, concurrency: usize) -> Self {
    let mut child = Command::new(env!("CARGO_BIN_EXE_familiar-kernel"))
      .env_clear()
      .env(
        "FAMILIAR_MEMORY_BYTES",
        (memory_mib * 1024 * 1024).to_string(),
      )
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .spawn()
      .unwrap();
    let mut worker = Self {
      stdin: child.stdin.take().unwrap(),
      stdout: BufReader::new(child.stdout.take().unwrap()),
      released: Vec::new(),
      child,
    };
    let confined = cfg!(all(target_arch = "x86_64", target_pointer_width = "64"));
    worker.send(json!({
      "kind": if confined { "confined_init" } else { "init" },
      "concurrency": concurrency,
      "methods": {
        "ws": ["shell", "fs.readFile", "mcp_tool_call", "tools", "describe"],
        "node": ["shell"], "global": ["mcp_tool_call"], "result": ["read"],
      },
    }));
    if confined {
      assert_eq!(
        worker.next_frame(),
        json!({"kind": "confined", "policy": "linux-x86_64-v1"})
      );
    }
    worker
  }

  fn send(&mut self, frame: Value) {
    writeln!(self.stdin, "{frame}").unwrap();
    self.stdin.flush().unwrap();
  }

  fn next_frame(&mut self) -> Value {
    let mut line = String::new();
    assert_ne!(
      self.stdout.read_line(&mut line).unwrap(),
      0,
      "executor closed the pipe"
    );
    serde_json::from_str(&line).unwrap()
  }

  fn next(&mut self) -> Value {
    loop {
      let frame = self.next_frame();
      if frame["kind"] != "release" {
        return frame;
      }
      for handle in frame["handles"].as_array().unwrap() {
        let handle = handle.as_u64().unwrap();
        assert!(!self.released.contains(&handle), "released {handle} twice");
        self.released.push(handle);
      }
    }
  }

  fn start_run(&mut self, run: u64, code: &str, timeout: u64) {
    self.send(json!({"kind": "run", "run": run, "code": code, "timeout": timeout}));
  }

  fn done(&mut self, run: u64) -> Value {
    let frame = self.next();
    assert_eq!(frame["kind"], "done", "{frame}");
    assert_eq!(frame["run"], run, "{frame}");
    frame
  }

  fn streamed(&mut self, run: u64) -> (String, Value) {
    let mut body = String::new();
    loop {
      let frame = self.next();
      assert_eq!(frame["run"], run);
      match frame["kind"].as_str().unwrap() {
        "chunk" => {
          let text = frame["text"].as_str().unwrap();
          assert!(!text.is_empty() && text.len() <= 64 * 1024);
          body.push_str(text);
        }
        "done" => {
          assert_eq!(frame["streamed"], true, "{frame}");
          assert!(frame.get("value").is_none());
          self.ready(run);
          return (body, frame);
        }
        kind => panic!("unexpected {kind} frame"),
      }
    }
  }

  fn ready(&mut self, run: u64) {
    assert_eq!(self.next(), json!({"kind": "ready", "run": run}));
  }

  fn run(&mut self, run: u64, code: &str) -> Value {
    self.start_run(run, code, 3000);
    let done = self.done(run);
    if done["fatal"] != true {
      self.ready(run);
    }
    done
  }

  fn call(&mut self, run: u64, target: &str, method: &str, args: Value) -> Value {
    let frame = self.next();
    assert_eq!(frame["kind"], "call", "{frame}");
    assert_eq!(frame["run"], run, "{frame}");
    assert_eq!(frame["target"], target, "{frame}");
    assert_eq!(frame["method"], method, "{frame}");
    assert_eq!(frame["args"], args, "{frame}");
    frame
  }

  fn reply(&mut self, call: &Value, value: Value) {
    self.send(json!({"kind": "reply", "run": call["run"], "id": call["id"], "value": value}));
  }
}

impl Drop for Worker {
  fn drop(&mut self) {
    let _ = self.child.kill();
    let _ = self.child.wait();
  }
}

#[test]
fn erasable_types_shadowing_and_old_closures() {
  let mut worker = Worker::start(256, 16);
  let first = worker.run(
    1,
    "type OldType = number; let counter: OldType = 1;\n\
     const label = 'old'; function read() { return [counter, label]; }\n\
     function f<T>(arg: T): T { return arg; }\n\
     const T = 8, x = 3; return f<T>(x);",
  );
  assert_eq!(first["value"], 3, "{first}");
  let second = worker.run(
    2,
    "const label: DoesNotNeedToExist = 'new'; await Promise.resolve();\n\
     counter = 7; globalThis.eval = () => { throw 'wrong eval'; };\n\
     return [read(), label];",
  );
  assert_eq!(second["value"], json!([[7, "old"], "new"]), "{second}");
  let third = worker.run(
    3,
    "let counter = 99; const result = [read(), counter];\n\
     try { label = 'write forbidden'; } catch (error) { result.push(error instanceof TypeError); }\n\
     return result;",
  );
  assert_eq!(third["value"], json!([[7, "old"], 99, true]), "{third}");
}

#[test]
fn exceptions_preserve_state_and_tdz_but_syntax_never_runs() {
  let mut worker = Worker::start(256, 16);
  assert_eq!(worker.run(1, "let count = 1; return count;")["value"], 1);
  let duplicate = worker.run(2, "count = 99;\nconst n = 1; const n = 2;");
  assert_eq!(
    duplicate["error"]["code"], "code_mode_syntax",
    "{duplicate}"
  );
  assert_eq!(duplicate["error"]["data"]["line"], 2, "{duplicate}");
  let enum_decl = worker.run(3, "count = 99;\nenum NotErasable { A }");
  assert_eq!(
    enum_decl["error"]["code"], "code_mode_syntax",
    "{enum_decl}"
  );
  assert_eq!(enum_decl["error"]["data"]["line"], 2, "{enum_decl}");
  let ordinary = worker.run(
    4,
    "const before = ++count;\nthrow new Error('ordinary');\nlet never = 1;",
  );
  assert_eq!(
    ordinary["error"]["code"], "code_mode_exception",
    "{ordinary}"
  );
  assert_eq!(ordinary["error"]["message"], "ordinary", "{ordinary}");
  assert_eq!(ordinary["error"]["data"]["line"], 2, "{ordinary}");
  let later = worker.run(
    5,
    "try { never; } catch (e) { return [before, count, e instanceof ReferenceError]; }",
  );
  assert_eq!(later["value"], json!([2, 2, true]), "{later}");
  let tdz = worker.run(6, "const count = count + 1; return count;");
  assert_eq!(tdz["error"]["code"], "code_mode_exception", "{tdz}");
}

#[test]
fn bridge_resolves_out_of_order_and_preserves_raw_targets_and_values() {
  let mut worker = Worker::start(256, 2);
  worker.start_run(
    1,
    "const w = target('ws:demo');\n\
     const a = w.fs.readFile({path: 'README'});\n\
     const b = w.mcp['svc-raw']['lookup:file']({target:'business'});\n\
     const c = target('result').read({path:'.',selector:'1'});\n\
     return Promise.all([a, b.catch(e => [e instanceof Error,e.code,e.message,e.data]), c]);",
    3000,
  );
  let a = worker.call(1, "ws:demo", "fs.readFile", json!({"path":"README"}));
  let b = worker.call(
    1,
    "ws:demo",
    "mcp_tool_call",
    json!({"server":"svc-raw","tool":"lookup:file","arguments":{"target":"business"}}),
  );
  assert_eq!(a["handle"], b["handle"]);
  worker.send(json!({"kind":"reply","run":1,"id":b["id"],"error":{
    "code":"denied","message":"not allowed","data":{"reason":"policy"},
  }}));
  let c = worker.call(1, "result", "read", json!({"path":".","selector":"1"}));
  worker.reply(&c, json!(null));
  worker.reply(&a, json!({"content":"file"}));
  let done = worker.done(1);
  assert_eq!(
    done["value"],
    json!([{"content":"file"},[true,"denied","not allowed",{"reason":"policy"}],null]),
    "{done}"
  );
  assert_eq!(done["pending"], json!([]));
  worker.ready(1);

  worker.start_run(
    2,
    "return Promise.all([w.tools(), target('ws:demo').describe({name:'shell'})]);",
    3000,
  );
  let d = worker.call(2, "ws:demo", "tools", json!({}));
  let e = worker.call(2, "ws:demo", "describe", json!({"name":"shell"}));
  assert_eq!(d["handle"], a["handle"]);
  assert_ne!(d["handle"], e["handle"]);
  worker.reply(&e, json!("help"));
  worker.reply(&d, json!(["shell"]));
  assert_eq!(worker.done(2)["value"], json!([["shell"], "help"]));
  worker.ready(2);
}

#[test]
fn unawaited_calls_do_not_resume_callbacks_or_dispatch_queue() {
  let mut worker = Worker::start(256, 1);
  worker.start_run(
    1,
    "let callbacks = 0; const w = target('ws:demo');\n\
     w.shell({command:'issued'}).then(() => { callbacks++; return w.shell({command:'late'}); });\n\
     w.shell({command:'queued'});\n\
     const failure = new Error('ordinary');\n\
     Object.defineProperty(failure, 'message', {get() { try { w.shell({command:'formatting'}); } catch {} return 'ordinary'; }});\n\
     throw failure;",
    3000,
  );
  let first = worker.call(1, "ws:demo", "shell", json!({"command":"issued"}));
  assert_eq!(worker.next(), json!({"kind":"seal", "run":1}));
  let done = worker.done(1);
  assert_eq!(done["withdrawn"], 1, "{done}");
  assert_eq!(done["pending"], json!([first["id"]]), "{done}");
  assert_eq!(done["error"]["message"], "ordinary", "{done}");
  worker.reply(&first, json!(true));
  worker.ready(1);
  let next = worker.run(2, "await Promise.resolve(); return callbacks;");
  assert_eq!(next["value"], 0, "{next}");

  let thenable = worker.run(
    3,
    "return { then(resolve) {\n\
       resolve('settled');\n\
       try { w.shell({command:'after settlement in same job'}); } catch {}\n\
     } };",
  );
  assert_eq!(thenable["value"], "settled", "{thenable}");
}

#[test]
fn uncaught_host_failure_keeps_its_code_payload_and_invocation_line() {
  let mut worker = Worker::start(256, 16);
  worker.start_run(
    1,
    "const w = target('ws:demo');\n// call below\nreturn w.shell({command:'test'});",
    3000,
  );
  let called = worker.call(1, "ws:demo", "shell", json!({"command":"test"}));
  worker.send(json!({"kind":"reply","run":1,"id":called["id"],"error":{
    "code":"policy_denied","message":"not granted","data":["raw",false],
  }}));
  let done = worker.done(1);
  assert_eq!(done["error"]["code"], "policy_denied", "{done}");
  assert_eq!(done["error"]["message"], "not granted", "{done}");
  assert_eq!(done["error"]["data"]["line"], 3, "{done}");
  assert_eq!(
    done["error"]["data"]["toolData"],
    json!(["raw", false]),
    "{done}"
  );
  worker.ready(1);
  let forged = worker.run(
    2,
    "throw Object.assign(new Error('guest'), {code:'policy_denied',data:'fake'});",
  );
  assert_eq!(forged["error"]["code"], "code_mode_exception", "{forged}");
  assert!(forged["error"]["data"].get("toolData").is_none());
}

#[test]
fn pending_promises_keep_values_but_not_reactions_from_finished_cells() {
  let mut worker = Worker::start(256, 16);
  assert_eq!(
    worker.run(
      1,
      "
    const log = [];
    let resolve;
    const saved = new Promise(settle => { resolve = settle; });
    const record = (event) => { log.push(event); return event; };
    saved.then(() => record('stale then'));
    void (async () => { await saved; record('stale await'); })();
    return 'first';
  "
    )["value"],
    "first"
  );
  assert_eq!(
    worker.run(
      2,
      "
    saved.then(() => record('second stale then'));
    void (async () => { await saved; record('second stale await'); })();
    return 'second';
  "
    )["value"],
    "second"
  );
  let fresh = worker.run(
    3,
    "
    const ordered = saved.then(x => [record('fresh then'), x]);
    const awaited = (async () => { const x = await saved; return [record('fresh await'), x]; })();
    resolve(42);
    return [await ordered, await awaited, log];
  ",
  );
  assert_eq!(
    fresh["value"],
    json!([
      ["fresh then", 42],
      ["fresh await", 42],
      ["fresh then", "fresh await"]
    ]),
    "{fresh}"
  );
}

#[test]
fn only_dead_receiver_bindings_are_released_after_their_last_reply() {
  let mut worker = Worker::start(256, 2);
  worker.start_run(
    1,
    "let extracted = target('ws:demo').shell;\n\
     await extracted({command:'keep'});\n\
     target('ws:demo').shell({command:'in flight'});\n\
     return 'settled';",
    3000,
  );
  let saved = worker.call(1, "ws:demo", "shell", json!({"command":"keep"}));
  let saved_handle = saved["handle"].as_u64().unwrap();
  worker.reply(&saved, json!(null));
  let ephemeral = worker.call(1, "ws:demo", "shell", json!({"command":"in flight"}));
  let ephemeral_handle = ephemeral["handle"].as_u64().unwrap();
  assert_ne!(saved_handle, ephemeral_handle);
  assert_eq!(worker.next(), json!({"kind":"seal", "run":1}));
  assert_eq!(worker.done(1)["value"], "settled");
  assert!(
    worker.released.is_empty(),
    "release before reply or while retained"
  );
  worker.reply(&ephemeral, json!(null));
  worker.ready(1);
  assert_eq!(worker.released, [ephemeral_handle]);

  worker.start_run(
    2,
    "const value = await extracted({command:'same'}); extracted = undefined; return value;",
    3000,
  );
  let retained = worker.call(2, "ws:demo", "shell", json!({"command":"same"}));
  assert_eq!(retained["handle"], saved_handle);
  worker.reply(&retained, json!(42));
  assert_eq!(worker.done(2)["value"], 42);
  worker.ready(2);
  assert_eq!(worker.released, [ephemeral_handle, saved_handle]);
}

#[test]
fn method_surface_updates_per_cell_and_overrides_exact_targets() {
  let mut worker = Worker::start(256, 16);
  worker.send(json!({
    "kind": "run",
    "run": 1,
    "timeout": 3000,
    "code": "\
      const demo = target('ws:demo');\
      const other = target('ws:other');\
      return [\
        Object.keys(demo).sort(),\
        typeof other.shell,\
        typeof other.recall,\
        Object.keys(other).sort(),\
        typeof globalThis.setMethods\
      ];",
    "methods": {
      "ws": ["shell", "tools"],
      "node": ["shell"],
      "global": [],
      "result": ["read"],
      "targets": {
        "ws:demo": ["shell", "tools", "recall", "retain"]
      }
    }
  }));
  let first = worker.done(1);
  assert_eq!(
    first["value"],
    json!([
      ["recall", "retain", "shell", "tools"],
      "function",
      "undefined",
      ["shell", "tools"],
      "undefined"
    ]),
    "{first}"
  );
  worker.ready(1);

  worker.send(json!({
    "kind": "run",
    "run": 2,
    "timeout": 3000,
    "code": "\
      const next = target('ws:demo');\
      return [Object.keys(next).sort(), typeof demo.recall, typeof next.retain];",
    "methods": {
      "ws": ["shell"],
      "node": [],
      "global": [],
      "result": ["read"],
      "targets": {
        "ws:demo": ["shell", "recall"]
      }
    }
  }));
  let second = worker.done(2);
  assert_eq!(
    second["value"],
    json!([["recall", "shell"], "function", "undefined"]),
    "{second}"
  );
  worker.ready(2);
}

#[test]
fn receiver_generation_is_captured_at_creation_and_follows_handle() {
  let mut worker = Worker::start(256, 16);
  worker.send(json!({
    "kind": "run",
    "run": 1,
    "timeout": 3000,
    "code": "const saved = target('ws:demo'); await saved.shell({command:'one'}); return 'ok';",
    "methods": {
      "ws": ["shell"], "node": [], "global": [], "result": [],
      "targets": { "ws:demo": ["shell"] },
      "tokens": { "ws:demo": "generation-a" }
    }
  }));
  let first = worker.call(1, "ws:demo", "shell", json!({"command":"one"}));
  assert_eq!(first["generation"], "generation-a", "{first}");
  let saved_handle = first["handle"].clone();
  worker.reply(&first, json!(null));
  assert_eq!(worker.done(1)["value"], "ok");
  worker.ready(1);

  worker.send(json!({
    "kind": "run",
    "run": 2,
    "timeout": 3000,
    "code": "\
      const fresh = target('ws:demo');\
      await fresh.shell({command:'fresh'});\
      await saved.shell({command:'old'});\
      return 'two';",
    "methods": {
      "ws": ["shell"], "node": [], "global": [], "result": [],
      "targets": { "ws:demo": ["shell"] },
      "tokens": { "ws:demo": "generation-b" }
    }
  }));
  let fresh = worker.call(2, "ws:demo", "shell", json!({"command":"fresh"}));
  assert_eq!(fresh["generation"], "generation-b", "{fresh}");
  assert_ne!(fresh["handle"], saved_handle, "{fresh}");
  worker.reply(&fresh, json!(null));
  let old = worker.call(2, "ws:demo", "shell", json!({"command":"old"}));
  assert_eq!(old["generation"], "generation-a", "{old}");
  assert_eq!(old["handle"], saved_handle, "{old}");
  worker.reply(&old, json!(null));
  assert_eq!(worker.done(2)["value"], "two");
  worker.ready(2);
}

#[test]
fn host_and_transfer_use_their_own_bindings_without_receivers() {
  let mut worker = Worker::start(256, 16);
  worker.send(json!({
    "kind": "run",
    "run": 1,
    "timeout": 3000,
    "code": "\
      const listed = await host.tools();\
      const help = await host.describe({name:'todo_write'});\
      const todo = await host.todo_write({todos:[{id:'1'}]});\
      const copied = await transfer({\
        from:{target:'ws:a',path:'src'},\
        to:{target:'ws:b',path:'dst'},\
        overwrite:false\
      });\
      return [listed, help, todo, copied];",
    "methods": {
      "ws": [],
      "node": [],
      "global": [],
      "result": [],
      "host": ["todo_write"],
      "hostGeneration": "host-gen-1",
      "transfer": true
    }
  }));
  let tools = worker.call(1, "host", "tools", json!({}));
  assert_eq!(tools["generation"], "host-gen-1", "{tools}");
  let host_handle = tools["handle"].clone();
  worker.reply(
    &tools,
    json!({"builtin": [{"name": "todo_write", "description": "Update todos"}]}),
  );
  let describe = worker.call(1, "host", "describe", json!({"name": "todo_write"}));
  assert_eq!(describe["handle"], host_handle, "{describe}");
  assert_eq!(describe["generation"], "host-gen-1", "{describe}");
  worker.reply(
    &describe,
    json!({"name": "todo_write", "description": "Update todos", "parameters": {"type": "object"}}),
  );
  let todo = worker.call(1, "host", "todo_write", json!({"todos": [{"id": "1"}]}));
  assert_eq!(todo["handle"], host_handle, "{todo}");
  assert_eq!(todo["generation"], "host-gen-1", "{todo}");
  worker.reply(&todo, json!({"ok": true}));
  let transferred = worker.call(
    1,
    "transfer",
    "transfer",
    json!({
      "from": {"target": "ws:a", "path": "src"},
      "to": {"target": "ws:b", "path": "dst"},
      "overwrite": false
    }),
  );
  assert_ne!(transferred["handle"], host_handle, "{transferred}");
  assert_eq!(transferred["generation"], "", "{transferred}");
  worker.reply(&transferred, json!({"status": "completed"}));
  let done = worker.done(1);
  assert_eq!(
    done["value"],
    json!([
      {"builtin": [{"name": "todo_write", "description": "Update todos"}]},
      {
        "name": "todo_write",
        "description": "Update todos",
        "parameters": {"type": "object"}
      },
      {"ok": true},
      {"status": "completed"}
    ]),
    "{done}"
  );
  worker.ready(1);

  worker.send(json!({
    "kind": "run",
    "run": 2,
    "timeout": 3000,
    "code": "const saved = host.todo_write; await saved({todos:[]}); return 'saved';",
    "methods": {
      "ws": [],
      "node": [],
      "global": [],
      "result": [],
      "host": ["todo_write"],
      "hostGeneration": "host-gen-1",
      "transfer": true
    }
  }));
  let saved = worker.call(2, "host", "todo_write", json!({"todos": []}));
  assert_eq!(saved["generation"], "host-gen-1", "{saved}");
  let saved_handle = saved["handle"].clone();
  worker.reply(&saved, json!(null));
  assert_eq!(worker.done(2)["value"], "saved");
  worker.ready(2);

  worker.send(json!({
    "kind": "run",
    "run": 3,
    "timeout": 3000,
    "code": "\
      const next = await host.todo_write({todos:[]});\
      await saved({todos:[]});\
      return next;",
    "methods": {
      "ws": [],
      "node": [],
      "global": [],
      "result": [],
      "host": ["todo_write"],
      "hostGeneration": "host-gen-2",
      "transfer": true
    }
  }));
  let fresh = worker.call(3, "host", "todo_write", json!({"todos": []}));
  assert_eq!(fresh["generation"], "host-gen-2", "{fresh}");
  assert_ne!(fresh["handle"], saved_handle, "{fresh}");
  worker.reply(&fresh, json!("fresh"));
  let old = worker.call(3, "host", "todo_write", json!({"todos": []}));
  assert_eq!(old["generation"], "host-gen-1", "{old}");
  assert_eq!(old["handle"], saved_handle, "{old}");
  worker.reply(&old, json!("old"));
  assert_eq!(worker.done(3)["value"], "fresh");
  worker.ready(3);

  let mut plain = Worker::start(256, 16);
  let disabled = plain.run(
    1,
    "return [typeof transfer, typeof host.tools, typeof host.todo_write];",
  );
  assert_eq!(
    disabled["value"],
    json!(["undefined", "function", "undefined"])
  );
}

#[test]
fn standalone_memory_uses_explicit_targets_and_current_visibility() {
  let mut worker = Worker::start(256, 16);
  worker.send(json!({
    "kind": "run", "run": 1, "timeout": 3000,
    "code": "\
      const savedWrite = retain;\
      const savedRead = recall;\
      const saved = await savedWrite({targets:['ws:demo','global'],text:'note'});\
      return await target('ws:demo').recall({query:saved.id});",
    "methods": {
      "ws": [], "node": [], "global": [], "result": [],
      "targets": {"ws:demo": ["recall"]},
      "tokens": {"ws:demo": "prepared-ws"},
      "memory": ["recall", "retain", "memory_edit", "forget", "memory_delete"]
    }
  }));
  let saved = worker.call(
    1,
    "memory",
    "retain",
    json!({"targets": ["ws:demo", "global"], "text": "note"}),
  );
  worker.reply(&saved, json!({"id": "saved-id"}));
  let recalled = worker.call(1, "ws:demo", "recall", json!({"query": "saved-id"}));
  assert_eq!(recalled["generation"], "prepared-ws");
  worker.reply(&recalled, json!({"items": ["note"]}));
  assert_eq!(worker.done(1)["value"], json!({"items": ["note"]}));
  worker.ready(1);

  worker.send(json!({
    "kind": "run", "run": 2, "timeout": 3000,
    "code": "\
      let denied = false;\
      try { await savedWrite({targets:['global'],text:'forbidden'}); }\
      catch (error) { denied = error instanceof TypeError; }\
      const visible = await savedRead({targets:['global','ws:demo'],match:'all'});\
      return [typeof retain, denied, visible];",
    "methods": {
      "ws": [], "node": [], "global": [], "result": [], "memory": ["recall"]
    }
  }));
  let recalled = worker.call(
    2,
    "memory",
    "recall",
    json!({"targets": ["global", "ws:demo"], "match": "all"}),
  );
  worker.reply(&recalled, json!({"items": ["note"]}));
  assert_eq!(
    worker.done(2)["value"],
    json!(["undefined", true, {"items": ["note"]}])
  );
  worker.ready(2);
}

#[test]
fn tool_call_count_does_not_limit_a_cell_or_session() {
  let mut worker = Worker::start(256, 2);
  worker.start_run(1, "const w = target('ws:demo'); let sum = 0; for (let i = 0; i < 260; ++i) sum += await w.shell({command:String(i)}); return sum;", 5000);
  for i in 0..260 {
    let call = worker.call(1, "ws:demo", "shell", json!({"command":i.to_string()}));
    worker.reply(&call, json!(1));
  }
  assert_eq!(worker.done(1)["value"], 260);
  worker.ready(1);
  for run in 2..=260 {
    worker.start_run(
      run,
      "sum += await w.shell({command:'next'}); return sum;",
      3000,
    );
    let call = worker.call(run, "ws:demo", "shell", json!({"command":"next"}));
    worker.reply(&call, json!(3));
    assert_eq!(worker.done(run)["value"], 260 + (run - 1) * 3);
    worker.ready(run);
  }
}

#[test]
fn parser_containment_and_module_access() {
  let mut worker = Worker::start(256, 16);
  let escape = worker.run(
    1,
    "}), globalThis.invalidCellRan = true, (async function(){",
  );
  assert_eq!(escape["error"]["code"], "code_mode_syntax", "{escape}");
  let denied = worker.run(2, "let rejected = false; try { await import('node:fs'); } catch { rejected = true; }\n\
    return [typeof process, typeof require, typeof fetch, typeof Deno, typeof os, typeof invalidCellRan, typeof FinalizationRegistry, arguments.length, rejected];");
  assert_eq!(
    denied["value"],
    json!([
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      "undefined",
      0,
      true
    ]),
    "{denied}"
  );
}

#[test]
fn runaway_cleanup_closes_without_announcing_ready() {
  let mut worker = Worker::start(256, 16);
  worker.start_run(
    1,
    "const again = () => { Promise.resolve().then(again); };\n\
     Promise.resolve().then(again); return 'settled';",
    500,
  );
  let done = worker.done(1);
  assert_eq!(done["value"], "settled", "{done}");
  if worker.stdout.buffer().is_empty() {
    let mut fd = libc::pollfd {
      fd: worker.stdout.get_ref().as_raw_fd(),
      events: libc::POLLIN,
      revents: 0,
    };
    // Bound the test even if a regression leaves the child spinning.
    assert_eq!(
      unsafe { libc::poll(&mut fd, 1, 3000) },
      1,
      "cleanup did not finish"
    );
  }
  assert!(
    worker.stdout.fill_buf().unwrap().is_empty(),
    "unexpected frame after done"
  );
  assert!(worker.child.wait().unwrap().success());
}

#[test]
fn fatal_deadlines_and_memory_are_not_catchable_recovery() {
  for code in ["for (;;) {}", "return new Promise(() => {});"] {
    let mut worker = Worker::start(256, 16);
    worker.start_run(1, code, 100);
    let done = worker.done(1);
    assert_eq!(done["error"]["code"], "code_mode_timeout", "{done}");
    assert_eq!(done["fatal"], true, "{done}");
    assert!(worker.child.wait().unwrap().success());
  }
  let mut worker = Worker::start(48, 16);
  let done = worker.run(
    1,
    "try { new ArrayBuffer(128 << 20); } catch {} return 'still alive';",
  );
  assert_eq!(done["error"]["code"], "code_mode_memory", "{done}");
  assert_eq!(done["fatal"], true, "{done}");
  assert!(worker.child.wait().unwrap().success());
}

#[test]
fn errors_and_results_respect_the_frame_bound_without_silent_truncation() {
  let mut worker = Worker::start(256, 16);
  let large = worker.run(1, "throw Error('failure\\n'.repeat(9000) + 'terminal');");
  assert!(
    large["error"]["message"]
      .as_str()
      .unwrap()
      .ends_with("terminal")
  );
  assert_eq!(large["error"]["message"].as_str().unwrap().len(), 72_008);
  worker.start_run(
    2,
    "throw Error('a' + '\\u{1f642}'.repeat((4 << 20) + 1) + 'terminal');",
    5000,
  );
  let (error, done) = worker.streamed(2);
  assert_eq!(done["error"]["code"], "code_mode_exception");
  assert!(done["error"]["message"].as_str().unwrap().len() <= 1024);
  assert_eq!(error.len(), (16 << 20) + 13);
  assert!(error.starts_with("a\u{1f642}") && error.ends_with("terminal"));
  drop(error);
  worker.start_run(3, "return 'x'.repeat(17 << 20) + '\\nterminal';", 5000);
  let (value, done) = worker.streamed(3);
  assert!(done.get("error").is_none());
  assert_eq!(value.len(), (17 << 20) + 9);
  assert!(value.starts_with('x') && value.ends_with("\nterminal"));
  drop(value);
  worker.start_run(
    4,
    "return {data:'x'.repeat(17 << 20), terminal:true};",
    5000,
  );
  let (body, done) = worker.streamed(4);
  assert!(done.get("error").is_none());
  let json: Value = serde_json::from_str(&body).unwrap();
  assert_eq!(json["data"].as_str().unwrap().len(), 17 << 20);
  assert_eq!(json["terminal"], true);
  assert_eq!(worker.run(5, "return 'reusable';")["value"], "reusable");
}
