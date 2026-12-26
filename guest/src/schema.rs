//! Types of the request parameters in MCP 2025-11-25, and a check that walks over
//! a value without storing it. Unknown fields are allowed, as in the schema.

use core::fmt;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};

pub enum Type {
    Bool,
    Text,
    OneOf(&'static [&'static str]),
    /// A string or an integer.
    Token,
    ListOf(&'static Type),
    /// An object with any keys and values of one type.
    MapOf(&'static Type),
    /// At most 32 known fields.
    Object(&'static [Field]),
}

pub struct Field(&'static str, Need, &'static Type);

#[derive(PartialEq)]
enum Need {
    Required,
    Optional,
}
use Need::{Optional, Required};

const ANY_OBJECT: Type = Type::Object(&[]);

pub static META: Type = Type::Object(&[Field("progressToken", Optional, &Type::Token)]);

pub static IMPLEMENTATION: Type = Type::Object(&[
    Field("name", Required, &Type::Text),
    Field("version", Required, &Type::Text),
    Field("title", Optional, &Type::Text),
    Field("description", Optional, &Type::Text),
    Field("websiteUrl", Optional, &Type::Text),
    Field(
        "icons",
        Optional,
        &Type::ListOf(&Type::Object(&[
            Field("src", Required, &Type::Text),
            Field("mimeType", Optional, &Type::Text),
            Field("sizes", Optional, &Type::ListOf(&Type::Text)),
            Field("theme", Optional, &Type::OneOf(&["dark", "light"])),
        ])),
    ),
]);

pub static CLIENT_CAPABILITIES: Type = Type::Object(&[
    Field("experimental", Optional, &Type::MapOf(&ANY_OBJECT)),
    Field(
        "roots",
        Optional,
        &Type::Object(&[Field("listChanged", Optional, &Type::Bool)]),
    ),
    Field(
        "sampling",
        Optional,
        &Type::Object(&[
            Field("context", Optional, &ANY_OBJECT),
            Field("tools", Optional, &ANY_OBJECT),
        ]),
    ),
    Field(
        "elicitation",
        Optional,
        &Type::Object(&[
            Field("form", Optional, &ANY_OBJECT),
            Field("url", Optional, &ANY_OBJECT),
        ]),
    ),
    Field(
        "tasks",
        Optional,
        &Type::Object(&[
            Field("list", Optional, &ANY_OBJECT),
            Field("cancel", Optional, &ANY_OBJECT),
            Field(
                "requests",
                Optional,
                &Type::Object(&[
                    Field(
                        "sampling",
                        Optional,
                        &Type::Object(&[Field("createMessage", Optional, &ANY_OBJECT)]),
                    ),
                    Field(
                        "elicitation",
                        Optional,
                        &Type::Object(&[Field("create", Optional, &ANY_OBJECT)]),
                    ),
                ]),
            ),
        ]),
    ),
]);

/// Reads any value and tells whether it has the type. The depth of recursion is
/// that of the tables above, whatever the client sends.
#[derive(Clone, Copy)]
pub struct Check(pub &'static Type);

impl<'de> DeserializeSeed<'de> for Check {
    type Value = bool;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Check {
    type Value = bool;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any JSON value")
    }
    fn visit_bool<E>(self, _: bool) -> Result<bool, E> {
        Ok(matches!(self.0, Type::Bool))
    }
    fn visit_i64<E>(self, _: i64) -> Result<bool, E> {
        Ok(matches!(self.0, Type::Token))
    }
    fn visit_u64<E>(self, _: u64) -> Result<bool, E> {
        Ok(matches!(self.0, Type::Token))
    }
    fn visit_f64<E>(self, value: f64) -> Result<bool, E> {
        // In JSON Schema 1.0 is an integer, too.
        Ok(matches!(self.0, Type::Token) && value.fract() == 0.0)
    }
    fn visit_unit<E>(self) -> Result<bool, E> {
        Ok(false)
    }
    fn visit_str<E>(self, value: &str) -> Result<bool, E> {
        Ok(match self.0 {
            Type::Text | Type::Token => true,
            Type::OneOf(values) => values.contains(&value),
            _ => false,
        })
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
        let Type::ListOf(item) = self.0 else {
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            return Ok(false);
        };
        let mut valid = true;
        while let Some(fits) = seq.next_element_seed(Check(item))? {
            valid &= fits;
        }
        Ok(valid)
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
        match self.0 {
            Type::Object(fields) => {
                // One bit per field. Of a repeated key the last one counts.
                let (mut present, mut wrong) = (0u32, 0u32);
                while let Some(known) = map.next_key_seed(KeyOf(fields))? {
                    let Some(index) = known else {
                        map.next_value::<IgnoredAny>()?;
                        continue;
                    };
                    let bit = 1 << index;
                    present |= bit;
                    if map.next_value_seed(Check(fields[index].2))? {
                        wrong &= !bit;
                    } else {
                        wrong |= bit;
                    }
                }
                let complete = fields
                    .iter()
                    .enumerate()
                    .all(|(index, field)| field.1 != Required || present & (1 << index) != 0);
                Ok(complete && wrong == 0)
            }
            Type::MapOf(value) => {
                let mut valid = true;
                while map.next_key::<IgnoredAny>()?.is_some() {
                    valid &= map.next_value_seed(Check(value))?;
                }
                Ok(valid)
            }
            _ => {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(false)
            }
        }
    }
}

/// The index of a key among the known fields.
struct KeyOf(&'static [Field]);

impl<'de> DeserializeSeed<'de> for KeyOf {
    type Value = Option<usize>;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_identifier(self)
    }
}

impl<'de> Visitor<'de> for KeyOf {
    type Value = Option<usize>;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a key")
    }
    fn visit_str<E>(self, key: &str) -> Result<Self::Value, E> {
        Ok(self.0.iter().position(|field| field.0 == key))
    }
}
