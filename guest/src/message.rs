//! Reads the host envelope without building a tree of it.
//!
//! A client may put up to 64 KiB of anything into `_meta`. Skipping it costs
//! far less fuel than storing it, so only the fields the server uses are kept.

use core::fmt;

use serde::{
    de::{IgnoredAny, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::Value;

#[derive(Deserialize)]
pub struct Envelope {
    pub protocol_version: String,
    pub message: Message,
}

/// Whatever a client put into the other fields, `id` must survive: the answer
/// has to carry it. So a wrong `method` is kept as a shape, and of a repeated
/// key the last one counts, as in the host.
#[derive(Default)]
pub struct Message {
    /// Absent in a client's response.
    pub method: Option<Shape>,
    /// Absent in a notification. The host lets only strings and integers in.
    pub id: Option<Value>,
    pub params: Params,
}

/// What the server needs to know about a value.
#[derive(Debug, PartialEq)]
pub enum Shape {
    Text(String),
    Number,
    Object { empty: bool },
    Other,
}

#[derive(Default)]
pub enum Params {
    #[default]
    Absent,
    Object(Fields),
    Other,
}

/// Every parameter that any supported method looks at.
///
/// `task` is skipped on purpose. MCP 2025-11-25, "Task Support and Handling": a
/// receiver that does not declare the task capability MUST process the request
/// normally and ignore the task metadata.
#[derive(Default)]
pub struct Fields {
    pub name: Option<Shape>,
    pub arguments: Option<Shape>,
    pub cursor: Option<Shape>,
    pub protocol_version: Option<Shape>,
    pub capabilities: Option<Capabilities>,
    /// Whether `clientInfo` has the text fields that MCP requires.
    pub client_info: Option<Implementation>,
    pub meta: Option<Meta>,
}

/// `clientInfo`. The server reads none of it, so it only checks the two fields
/// that MCP requires.
pub struct Implementation {
    pub valid: bool,
}

/// The client's `capabilities`. This server uses none of them, so it only checks
/// that each known one is an object, and nothing inside them.
pub struct Capabilities {
    pub valid: bool,
}

/// `_meta` of any request: an object whose `progressToken`, if there is one, is
/// a string or a number. The server sends no progress and ignores the rest.
pub struct Meta {
    pub valid: bool,
}

/// Visitor methods for everything that is neither an object nor a string.
/// Numbers may have a value of their own.
macro_rules! other {
    ($value:expr) => {
        other!($value, $value);
    };
    ($value:expr, $number:expr) => {
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("any JSON value")
        }
        fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
            Ok($value)
        }
        fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
            Ok($number)
        }
        fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
            Ok($number)
        }
        fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
            Ok($number)
        }
        fn visit_unit<E>(self) -> Result<Self::Value, E> {
            Ok($value)
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok($value)
        }
    };
}

impl<'de> Deserialize<'de> for Shape {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ShapeVisitor;
        impl<'de> Visitor<'de> for ShapeVisitor {
            type Value = Shape;
            other!(Shape::Other, Shape::Number);
            fn visit_str<E>(self, text: &str) -> Result<Shape, E> {
                Ok(Shape::Text(text.into()))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Shape, A::Error> {
                let mut empty = true;
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {
                    empty = false;
                }
                Ok(Shape::Object { empty })
            }
        }
        deserializer.deserialize_any(ShapeVisitor)
    }
}

impl<'de> Deserialize<'de> for Message {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "lowercase")]
        enum Field {
            Method,
            Id,
            Params,
            #[serde(other)]
            Unknown,
        }
        struct MessageVisitor;
        impl<'de> Visitor<'de> for MessageVisitor {
            type Value = Message;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON-RPC message")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Message, A::Error> {
                let mut message = Message::default();
                while let Some(field) = map.next_key()? {
                    match field {
                        Field::Method => message.method = Some(map.next_value()?),
                        Field::Id => message.id = Some(map.next_value()?),
                        Field::Params => message.params = map.next_value()?,
                        Field::Unknown => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(message)
            }
        }
        deserializer.deserialize_map(MessageVisitor)
    }
}

impl<'de> Deserialize<'de> for Meta {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        enum Field {
            #[serde(rename = "progressToken")]
            ProgressToken,
            #[serde(other)]
            Unknown,
        }
        struct MetaVisitor;
        impl<'de> Visitor<'de> for MetaVisitor {
            type Value = Meta;
            other!(Meta { valid: false });
            fn visit_str<E>(self, _: &str) -> Result<Meta, E> {
                Ok(Meta { valid: false })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Meta, A::Error> {
                let mut valid = true;
                while let Some(field) = map.next_key()? {
                    match field {
                        Field::ProgressToken => {
                            valid = matches!(map.next_value()?, Shape::Text(_) | Shape::Number);
                        }
                        Field::Unknown => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(Meta { valid })
            }
        }
        deserializer.deserialize_any(MetaVisitor)
    }
}

impl<'de> Deserialize<'de> for Capabilities {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "lowercase")]
        enum Field {
            Experimental,
            Roots,
            Sampling,
            Elicitation,
            Tasks,
            /// A later revision may define it in any form.
            #[serde(other)]
            Unknown,
        }
        struct CapabilitiesVisitor;
        impl<'de> Visitor<'de> for CapabilitiesVisitor {
            type Value = Capabilities;
            other!(Capabilities { valid: false });
            fn visit_str<E>(self, _: &str) -> Result<Capabilities, E> {
                Ok(Capabilities { valid: false })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Capabilities, A::Error> {
                let mut valid = true;
                while let Some(field) = map.next_key()? {
                    if let Field::Unknown = field {
                        map.next_value::<IgnoredAny>()?;
                        continue;
                    }
                    valid &= matches!(map.next_value()?, Shape::Object { .. });
                }
                Ok(Capabilities { valid })
            }
        }
        deserializer.deserialize_any(CapabilitiesVisitor)
    }
}

impl<'de> Deserialize<'de> for Implementation {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "lowercase")]
        enum Field {
            Name,
            Version,
            #[serde(other)]
            Unknown,
        }
        struct ImplementationVisitor;
        impl<'de> Visitor<'de> for ImplementationVisitor {
            type Value = Implementation;
            other!(Implementation { valid: false });
            fn visit_str<E>(self, _: &str) -> Result<Implementation, E> {
                Ok(Implementation { valid: false })
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Implementation, A::Error> {
                let (mut name, mut version) = (false, false);
                while let Some(field) = map.next_key()? {
                    let known = match field {
                        Field::Name => &mut name,
                        Field::Version => &mut version,
                        Field::Unknown => {
                            map.next_value::<IgnoredAny>()?;
                            continue;
                        }
                    };
                    *known = matches!(map.next_value()?, Shape::Text(_));
                }
                Ok(Implementation {
                    valid: name && version,
                })
            }
        }
        deserializer.deserialize_any(ImplementationVisitor)
    }
}

#[derive(Deserialize)]
enum Key {
    #[serde(rename = "name")]
    Name,
    #[serde(rename = "arguments")]
    Arguments,
    #[serde(rename = "cursor")]
    Cursor,
    #[serde(rename = "protocolVersion")]
    ProtocolVersion,
    #[serde(rename = "capabilities")]
    Capabilities,
    #[serde(rename = "clientInfo")]
    ClientInfo,
    #[serde(rename = "_meta")]
    Meta,
    #[serde(other)]
    Unknown,
}

impl<'de> Deserialize<'de> for Params {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ParamsVisitor;
        impl<'de> Visitor<'de> for ParamsVisitor {
            type Value = Params;
            other!(Params::Other);
            fn visit_str<E>(self, _: &str) -> Result<Params, E> {
                Ok(Params::Other)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Params, A::Error> {
                let mut fields = Fields::default();
                while let Some(key) = map.next_key()? {
                    let field = match key {
                        Key::ClientInfo => {
                            fields.client_info = Some(map.next_value()?);
                            continue;
                        }
                        Key::Meta => {
                            fields.meta = Some(map.next_value()?);
                            continue;
                        }
                        Key::Capabilities => {
                            fields.capabilities = Some(map.next_value()?);
                            continue;
                        }
                        Key::Name => &mut fields.name,
                        Key::Arguments => &mut fields.arguments,
                        Key::Cursor => &mut fields.cursor,
                        Key::ProtocolVersion => &mut fields.protocol_version,
                        Key::Unknown => {
                            map.next_value::<IgnoredAny>()?;
                            continue;
                        }
                    };
                    *field = Some(map.next_value()?);
                }
                Ok(Params::Object(fields))
            }
        }
        deserializer.deserialize_any(ParamsVisitor)
    }
}
