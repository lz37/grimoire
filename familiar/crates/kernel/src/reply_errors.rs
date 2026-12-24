use rquickjs::function::Constructor;
use rquickjs::{Ctx, Exception, Function, Object, Result, Value};
use serde_json::value::RawValue;

use crate::wire::ReplyError;

pub(crate) struct ReplyErrors<'js> {
  constructor: Constructor<'js>,
  record: Function<'js>,
  lookup: Function<'js>,
}

pub(crate) struct Details {
  pub(crate) code: String,
  pub(crate) data: Option<Box<RawValue>>,
  pub(crate) stack: Option<String>,
}

impl<'js> ReplyErrors<'js> {
  pub(crate) fn new(ctx: &Ctx<'js>) -> Result<Self> {
    // Preserve typed host metadata by Error identity, not guest-set properties.
    // Weak keys do not keep caught/discarded errors alive across calls or cells.
    let map: Object = ctx.eval(
      "(() => { const errors = new WeakMap(); return {\n       record: errors.set.bind(errors), lookup: errors.get.bind(errors) }; })()",
    )?;
    Ok(Self {
      constructor: ctx.globals().get("Error")?,
      record: map.get("record")?,
      lookup: map.get("lookup")?,
    })
  }

  pub(crate) fn at_callsite(&self) -> Result<Exception<'js>> {
    self.constructor.construct(("",))
  }

  pub(crate) fn decorate(
    &self,
    ctx: &Ctx<'js>,
    exception: &Exception<'js>,
    error: ReplyError,
  ) -> Result<()> {
    let object = exception.as_object();
    // The native Error constructor already defined its own message property.
    object.set("message", error.message)?;
    object.prop("code", error.code.as_str())?;
    let data = error.data.as_ref().map(|value| value.get());
    if let Some(data) = data {
      object.prop("data", ctx.json_parse(data)?)?;
    }

    let metadata = Object::new(ctx.clone())?;
    metadata.prop("code", error.code)?;
    metadata.prop("data", data)?;
    metadata.prop("stack", object.get::<_, Option<rquickjs::String>>("stack")?)?;
    self.record.call((object.clone(), metadata))
  }

  pub(crate) fn get(&self, exception: &Value<'js>) -> Result<Option<Details>> {
    let value: Option<Object> = self.lookup.call((exception.clone(),))?;
    value
      .map(|record| {
        // This raw JSON was already parsed at the wire boundary and never exposed
        // to the guest. Return the original, not a possibly edited Error.data.
        let data = record
          .get::<_, Option<String>>("data")?
          .map(|data| RawValue::from_string(data).expect("valid host reply data"));
        Ok(Details {
          code: record.get("code")?,
          data,
          stack: record.get("stack")?,
        })
      })
      .transpose()
  }
}
