using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Globalization;
using System.IO;
using System.Management.Automation;
using System.Management.Automation.Host;
using System.Management.Automation.Language;
using System.Management.Automation.Runspaces;
using System.Runtime.InteropServices;
using System.Security;
using System.Text;

namespace Weaved.Resident
{
    public static class Driver
    {
        internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private static bool? succeeded;

        // The hosted runspace keeps user variables and functions, not the wire
        // reader, writer, or loop variables.
        public static ScriptBlock Source { get; private set; }
        public static void Observe(bool success) { succeeded = success; }
        private const string Evaluate = ". ([Weaved.Resident.Driver]::Source)";
        private const string ObserveStatus = "\n\n[Weaved.Resident.Driver]::Observe($?)\n";

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern int FreeConsole();

        public static int Run(Stream pipe)
        {
            // NativeCommandProcessor decodes child stdout/stderr before the
            // host receives text. Set that decoder once, not on each turn.
            Console.OutputEncoding = new UTF8Encoding(false);
            using var input = new BinaryReader(pipe, Utf8, true);
            using var wire = new BinaryWriter(pipe, Utf8, true);
            var host = new ShellHost();
            using var runspace = RunspaceFactory.CreateRunspace(host);
            runspace.Open();
            wire.Write((byte)'R');
            wire.Flush();

            var buffer = new byte[16 * 1024];
            while (true)
            {
                string directory;
                try { directory = ReadField(input); }
                catch (EndOfStreamException) { return 0; }
                string bin = ReadField(input);
                string executable = ReadField(input);
                string endpoint = ReadField(input);
                string code = ReadField(input);

                var turn = new TurnOutput(wire, buffer);
                Console.SetOut(turn.Out);
                Console.SetError(turn.Error);
                try
                {
                    if (directory.Length != 0 && !SetDirectory(runspace, directory))
                    {
                        turn.Finish('D', 0, null);
                    }
                    else
                    {
                        using var bridge = new BridgeEnvironment(bin, executable, endpoint);
                        int status = RunCommand(runspace, code);
                        if (host.ExitCode is int exitCode)
                        {
                            turn.Finish('X', exitCode, string.Empty);
                            // Disposing a runspace with an outstanding thread job can
                            // block. Exit the actual interpreter with the requested code.
                            Environment.Exit(exitCode);
                        }
                        string cwd = runspace.SessionStateProxy.Path.CurrentFileSystemLocation.ProviderPath;
                        turn.Finish('S', status, cwd);
                    }
                }
                finally
                {
                    turn.Close();
                    Console.SetOut(TextWriter.Null);
                    Console.SetError(TextWriter.Null);
                }
                // The daemon sends this only after revoking the old bridge. A
                // thread job owns no separate PID and must be joined here.
                if (input.ReadByte() != (byte)'C') throw new InvalidDataException("expected turn cleanup");
                // Detach before the daemon kills any remaining conhost in the
                // job. Otherwise the next native command inherits a dead
                // console. PowerShell allocates another hidden one as needed.
                wire.Write(StopJobs(runspace) && FreeConsole() != 0 ? (byte)'K' : (byte)'F');
                wire.Flush();
            }
        }

        private static bool StopJobs(Runspace runspace)
        {
            try
            {
                while (true)
                {
                    using var query = PowerShell.Create();
                    query.Runspace = runspace;
                    var jobs = query.AddCommand("Microsoft.PowerShell.Core\\Get-Job")
                        .AddParameter("IncludeChildJob").Invoke();
                    if (query.HadErrors) return false;
                    bool stopped = false;
                    foreach (PSObject item in jobs)
                    {
                        if (item.BaseObject is not Job job) return false;
                        if (JobEnded(job)) continue;
                        try { job.StopJob(); }
                        catch (InvalidJobStateException) when (JobEnded(job)) { }
                        // The daemon bounds this handshake. If a task cannot
                        // stop, it retires the entire interpreter instead.
                        job.Finished.WaitOne();
                        if (!JobEnded(job)) return false;
                        stopped = true;
                    }
                    if (!stopped) return true;
                }
            }
            catch (RuntimeException) { return false; }
        }

        private static bool JobEnded(Job job) => job.JobStateInfo.State is
            JobState.Completed or JobState.Failed or JobState.Stopped;

        private static bool SetDirectory(Runspace runspace, string path)
        {
            using var command = PowerShell.Create();
            command.Runspace = runspace;
            command.AddCommand("Microsoft.PowerShell.Management\\Set-Location")
                .AddParameter("LiteralPath", path)
                .AddParameter("ErrorAction", ActionPreference.Stop);
            try
            {
                command.Invoke();
                return !command.HadErrors;
            }
            catch (RuntimeException error)
            {
                Console.Error.WriteLine(error.ErrorRecord);
                return false;
            }
        }

        private static ScriptBlock ObserveCommand(string code)
        {
            // Observe $? in the user script, not after its dot-source command:
            // that outer command can succeed even when a native pipeline fails.
            var script = Parser.ParseInput(code, out _, out ParseError[] errors);
            if (errors.Length != 0) throw new ParseException(errors);
            var block = script.EndBlock ?? script.ProcessBlock ?? script.BeginBlock;
            if (block == null && (script.CleanBlock != null || script.DynamicParamBlock != null))
                return script.GetScriptBlock();
            // For an explicit named block the extent ends just after its '}'.
            int end = block != null && !block.Unnamed ? block.Extent.EndOffset - 1 : code.Length;
            return ScriptBlock.Create(code.Insert(end, ObserveStatus));
        }

        private static int RunCommand(Runspace runspace, string code)
        {
            try { Source = ObserveCommand(code); }
            catch (ParseException error)
            {
                Console.Error.WriteLine(error.ErrorRecord);
                return 1;
            }
            succeeded = null;
            using var command = PowerShell.Create();
            command.Runspace = runspace;
            // Format through a streaming pipeline: native commands must not
            // bypass it and inherit the console process's null stdout.
            command.AddScript(Evaluate, false)
                .AddCommand("Microsoft.PowerShell.Utility\\Out-String").AddParameter("Stream")
                .AddCommand("Microsoft.PowerShell.Core\\Out-Default");
            ErrorRecord lastError = null;
            command.Streams.Error.DataAdded += (_, __) =>
            {
                foreach (ErrorRecord error in command.Streams.Error.ReadAll())
                {
                    Console.Error.WriteLine(error);
                    lastError = error;
                }
            };
            // These streams also notify the host. Don't accumulate a second
            // unbounded copy of those records in the SDK's collections.
            command.Streams.Warning.DataAdded += (_, __) => command.Streams.Warning.ReadAll();
            command.Streams.Verbose.DataAdded += (_, __) => command.Streams.Verbose.ReadAll();
            command.Streams.Debug.DataAdded += (_, __) => command.Streams.Debug.ReadAll();
            command.Streams.Information.DataAdded += (_, __) => command.Streams.Information.ReadAll();
            command.Streams.Progress.DataAdded += (_, __) => command.Streams.Progress.ReadAll();
            try { command.Invoke(); }
            catch (RuntimeException error)
            {
                if (!ReferenceEquals(lastError, error.ErrorRecord)) Console.Error.WriteLine(error.ErrorRecord);
                return 1;
            }
            finally { Source = null; }
            if (succeeded == true) return 0;
            if (succeeded == false && (lastError == null ||
                lastError.Exception is NativeCommandExitException ||
                lastError.FullyQualifiedErrorId is "NativeCommandError" or "NativeCommandErrorMessage"))
            {
                object native = runspace.SessionStateProxy.GetVariable("LASTEXITCODE");
                if (native is PSObject wrapped) native = wrapped.BaseObject;
                if (native is int status && status != 0) return status;
            }
            // A top-level return can bypass the observation without failing.
            return succeeded == false || lastError != null || command.HadErrors ? 1 : 0;
        }

        private static string ReadField(BinaryReader input)
        {
            int length = input.ReadInt32();
            byte[] bytes = input.ReadBytes(length);
            if (bytes.Length != length) throw new EndOfStreamException();
            return Utf8.GetString(bytes);
        }
    }

    // Hold the parent-visible transport outside the user's runspace. Every
    // writer is sealed at completion, even if a script kept a reference to it.
    internal sealed class TurnOutput
    {
        private static readonly Encoding Utf8 = new UTF8Encoding(false);
        private readonly BinaryWriter wire;
        private readonly byte[] buffer;
        private bool closed;
        internal readonly TextWriter Out;
        internal readonly TextWriter Error;

        internal TurnOutput(BinaryWriter wire, byte[] buffer)
        {
            this.wire = wire;
            this.buffer = buffer;
            Out = new ChannelWriter(this, (byte)'O');
            Error = new ChannelWriter(this, (byte)'E');
        }

        private void Write(byte tag, ReadOnlySpan<char> value)
        {
            if (value.IsEmpty) return;
            lock (wire)
            {
                if (closed) return;
                int offset = 0;
                while (offset < value.Length)
                {
                    int count = Math.Min(4096, value.Length - offset);
                    if (offset + count < value.Length && char.IsHighSurrogate(value[offset + count - 1])) count--;
                    int length = Utf8.GetBytes(value.Slice(offset, count), buffer);
                    wire.Write(tag);
                    wire.Write(length);
                    wire.Write(buffer, 0, length);
                    offset += count;
                }
                wire.Flush();
            }
        }

        internal void Finish(char tag, int status, string cwd)
        {
            lock (wire)
            {
                closed = true;
                wire.Write((byte)tag);
                if (cwd != null)
                {
                    byte[] bytes = Driver.Utf8.GetBytes(cwd);
                    wire.Write(status);
                    wire.Write(bytes.Length);
                    wire.Write(bytes);
                }
                wire.Flush();
            }
        }

        internal void Close() { lock (wire) closed = true; }

        private sealed class ChannelWriter : TextWriter
        {
            private readonly TurnOutput output;
            private readonly byte tag;
            internal ChannelWriter(TurnOutput output, byte tag) { this.output = output; this.tag = tag; }
            public override Encoding Encoding => Utf8;
            public override void Write(string value) => output.Write(tag, value.AsSpan());
            public override void Write(ReadOnlySpan<char> value) => output.Write(tag, value);
            public override void Write(char[] value, int index, int count) => output.Write(tag, value.AsSpan(index, count));
            public override void Write(char value)
            {
                Span<char> character = stackalloc char[1];
                character[0] = value;
                output.Write(tag, character);
            }
        }
    }

    internal sealed class BridgeEnvironment : IDisposable
    {
        private const string Executable = "TARGETCALL_BIN";
        private const string Endpoint = "TARGETCALL_SOCKET";
        private readonly string bin;
        private readonly string injected;
        private readonly bool hadPath;

        internal BridgeEnvironment(string bin, string executable, string endpoint)
        {
            this.bin = bin;
            if (bin.Length == 0) return;
            string path = Environment.GetEnvironmentVariable("PATH");
            hadPath = path != null;
            injected = hadPath ? path + ";" + bin : bin;
            Environment.SetEnvironmentVariable("PATH", injected);
            Environment.SetEnvironmentVariable(Executable, executable);
            Environment.SetEnvironmentVariable(Endpoint, endpoint);
        }

        public void Dispose()
        {
            if (bin.Length == 0) return;
            Environment.SetEnvironmentVariable(Executable, null);
            Environment.SetEnvironmentVariable(Endpoint, null);
            string path = Environment.GetEnvironmentVariable("PATH");
            if (path == null) return;
            if (!hadPath && path == injected)
            {
                Environment.SetEnvironmentVariable("PATH", null);
                return;
            }
            string[] entries = path.Split(';');
            Environment.SetEnvironmentVariable("PATH", string.Join(";", Array.FindAll(entries,
                entry => !entry.Equals(bin, StringComparison.OrdinalIgnoreCase))));
        }
    }

    internal sealed class ShellHost : PSHost
    {
        private readonly Guid id = Guid.NewGuid();
        private readonly PSHostUserInterface ui = new ShellUi();
        internal int? ExitCode { get; private set; }
        public override Guid InstanceId => id;
        public override string Name => "weaved";
        public override Version Version => new Version(1, 0);
        public override CultureInfo CurrentCulture => CultureInfo.CurrentCulture;
        public override CultureInfo CurrentUICulture => CultureInfo.CurrentUICulture;
        public override PSHostUserInterface UI => ui;
        public override void SetShouldExit(int exitCode) { ExitCode = exitCode; }
        public override void NotifyBeginApplication() { }
        public override void NotifyEndApplication() { }
        public override void EnterNestedPrompt() => throw ShellUi.Interactive();
        public override void ExitNestedPrompt() => throw ShellUi.Interactive();
    }

    internal sealed class ShellUi : PSHostUserInterface
    {
        public override PSHostRawUserInterface RawUI => null;
        public override string ReadLine() => null;
        public override SecureString ReadLineAsSecureString() => throw Interactive();
        public override void Write(string value) => Console.Write(value);
        public override void Write(ConsoleColor foreground, ConsoleColor background, string value) => Write(value);
        public override void WriteLine(string value) => Console.WriteLine(value);
        public override void WriteErrorLine(string value) => Console.Error.WriteLine(value);
        public override void WriteWarningLine(string value) => Console.WriteLine("WARNING: " + value);
        public override void WriteVerboseLine(string value) => Console.WriteLine("VERBOSE: " + value);
        public override void WriteDebugLine(string value) => Console.WriteLine("DEBUG: " + value);
        // Progress is transient terminal state, not program output.
        public override void WriteProgress(long sourceId, ProgressRecord record) { }
        public override Dictionary<string, PSObject> Prompt(string caption, string message, Collection<FieldDescription> descriptions) => throw Interactive();
        public override int PromptForChoice(string caption, string message, Collection<ChoiceDescription> choices, int defaultChoice) => throw Interactive();
        public override PSCredential PromptForCredential(string caption, string message, string userName, string targetName) => throw Interactive();
        public override PSCredential PromptForCredential(string caption, string message, string userName, string targetName,
            PSCredentialTypes allowed, PSCredentialUIOptions options) => throw Interactive();
        internal static PSNotSupportedException Interactive() => new PSNotSupportedException("the resident shell has no interactive input");
    }
}
