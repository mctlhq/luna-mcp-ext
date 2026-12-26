//! Stateless MCP 2025-11-25 server with one read-only tool.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::message::{Envelope, Fields, Meta, Params, Shape};

pub const PROTOCOL_VERSION: &str = "2025-11-25";
pub const VERSION: &str = if cfg!(feature = "test-version") {
    "0.1.1-test"
} else {
    env!("CARGO_PKG_VERSION")
};
const TOOL: &str = "station_status";

const INVALID_REQUEST: i32 = -32600;
const METHOD_NOT_FOUND: i32 = -32601;
const INVALID_PARAMS: i32 = -32602;

/// Same fields as `luna_v1.device_info`; an unknown field is an ABI change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceInfo {
    pub model: String,
    pub architecture: String,
    pub features: Vec<String>,
    pub uptime_s: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeviceError {
    Denied,
    Unavailable,
}

pub trait Device {
    fn info(&self) -> Result<DeviceInfo, DeviceError>;
}

struct RpcError {
    code: i32,
    message: &'static str,
}

fn error(code: i32, message: &'static str) -> RpcError {
    RpcError { code, message }
}

pub fn manifest() -> Vec<u8> {
    json!({
        "id": "mctl.luna-mcp",
        "version": VERSION,
        "abi": 1,
        "permissions": ["device.read"],
    })
    .to_string()
    .into_bytes()
}

/// Handles one host envelope and returns the envelope with the answer.
pub fn handle(input: &[u8], device: &dyn Device) -> Vec<u8> {
    let reply = match serde_json::from_slice::<Envelope>(input) {
        Ok(envelope) => answer(envelope, device),
        Err(_) => Some(failure(
            Value::Null,
            error(INVALID_REQUEST, "invalid host envelope"),
        )),
    };
    match reply {
        Some(message) => json!({"type": "response", "message": message}),
        None => json!({"type": "accepted"}),
    }
    .to_string()
    .into_bytes()
}

fn answer(envelope: Envelope, device: &dyn Device) -> Option<Value> {
    let message = envelope.message;
    // Without a method it is a client's response. This server never sends
    // requests, so it drops that.
    let method = message.method?;
    // Without an id it is a notification: `notifications/initialized`,
    // `notifications/cancelled` and unknown ones need no action here.
    let id = message.id?;
    let Shape::Text(method) = method else {
        return Some(failure(
            id,
            error(INVALID_REQUEST, "method must be a string"),
        ));
    };
    if envelope.protocol_version != PROTOCOL_VERSION {
        return Some(failure(
            id,
            error(INVALID_REQUEST, "unsupported protocol version"),
        ));
    }
    let result = match message.params {
        Params::Absent => dispatch(&method, &Fields::default(), device),
        Params::Object(Fields {
            meta: Some(Meta { valid: false }),
            ..
        }) => Err(error(INVALID_PARAMS, "invalid _meta")),
        Params::Object(params) => dispatch(&method, &params, device),
        Params::Other => Err(error(INVALID_PARAMS, "params must be an object")),
    };
    Some(match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(problem) => failure(id, problem),
    })
}

fn failure(id: Value, problem: RpcError) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": problem.code, "message": problem.message},
    })
}

fn dispatch(method: &str, params: &Fields, device: &dyn Device) -> Result<Value, RpcError> {
    match method {
        "initialize" => initialize(params),
        "ping" => Ok(json!({})),
        "tools/list" => {
            // There is one page, so no cursor was ever issued.
            if params.cursor.is_some() {
                return Err(error(INVALID_PARAMS, "unknown cursor"));
            }
            Ok(json!({"tools": [tool()]}))
        }
        "tools/call" => call(params, device),
        _ => Err(error(METHOD_NOT_FOUND, "method not found")),
    }
}

fn initialize(params: &Fields) -> Result<Value, RpcError> {
    let valid = matches!(params.protocol_version, Some(Shape::Text(_)))
        && params.capabilities.as_ref().is_some_and(|c| c.valid)
        && params.client_info.as_ref().is_some_and(|info| info.valid);
    if !valid {
        return Err(error(
            INVALID_PARAMS,
            "protocolVersion, capabilities and clientInfo with name and version are required",
        ));
    }
    // Whatever the client asked for, this is the only revision offered. A
    // client that cannot use it disconnects, as the specification says.
    Ok(json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {"tools": {}},
        "serverInfo": {"name": "luna-mcp", "title": "Luna", "version": VERSION},
    }))
}

fn tool() -> Value {
    json!({
        "name": TOOL,
        "title": "Station status",
        "description": "Reads the model, architecture and features of the Yandex Station that runs Luna, and how long Luna has been running. Read-only.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
        "outputSchema": {
            "type": "object",
            "properties": {
                "model": {"type": "string"},
                "architecture": {"type": "string"},
                "features": {"type": "array", "items": {"type": "string"}},
                "uptime_s": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Seconds since Luna started, not since the station booted",
                },
            },
            "required": ["model", "architecture", "features", "uptime_s"],
            "additionalProperties": false,
        },
        "annotations": {
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false,
        },
    })
}

fn call(params: &Fields, device: &dyn Device) -> Result<Value, RpcError> {
    match &params.name {
        Some(Shape::Text(name)) if name == TOOL => {}
        Some(Shape::Text(_)) => return Err(error(INVALID_PARAMS, "unknown tool")),
        _ => return Err(error(INVALID_PARAMS, "name is required")),
    }
    match params.arguments {
        None | Some(Shape::Object { empty: true }) => {}
        Some(_) => return Err(error(INVALID_PARAMS, "station_status takes no arguments")),
    }
    Ok(match device.info() {
        Ok(info) => json!({
            "content": [{"type": "text", "text": describe(&info)}],
            "structuredContent": info,
            "isError": false,
        }),
        Err(problem) => json!({
            "content": [{"type": "text", "text": match problem {
                DeviceError::Denied => "Нет разрешения device.read на чтение состояния Станции.",
                DeviceError::Unavailable => "Состояние Станции сейчас недоступно. Повторите позже.",
            }}],
            "isError": true,
        }),
    })
}

fn describe(info: &DeviceInfo) -> String {
    let unit = match (info.uptime_s % 10, info.uptime_s % 100) {
        (_, 11..=14) => "секунд",
        (1, _) => "секунду",
        (2..=4, _) => "секунды",
        _ => "секунд",
    };
    format!(
        "{}, {}. Luna работает {} {unit}.",
        info.model, info.architecture, info.uptime_s
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake(Result<DeviceInfo, DeviceError>);
    impl Device for Fake {
        fn info(&self) -> Result<DeviceInfo, DeviceError> {
            self.0.clone()
        }
    }

    fn fixture() -> Fake {
        let raw = include_bytes!("../../contract/fixtures/device-info.json");
        Fake(Ok(serde_json::from_slice(raw).unwrap()))
    }

    fn send(message: Value, device: &Fake) -> Value {
        let input = json!({"protocol_version": PROTOCOL_VERSION, "message": message}).to_string();
        serde_json::from_slice(&handle(input.as_bytes(), device)).unwrap()
    }

    fn request(method: &str, params: Value) -> Value {
        let reply = send(
            json!({"jsonrpc":"2.0","id":"a","method":method,"params":params}),
            &fixture(),
        );
        assert_eq!(reply["type"], "response");
        assert_eq!(reply["message"]["id"], "a");
        reply["message"].clone()
    }

    #[test]
    fn matches_the_contract_fixtures() {
        let parse = |raw: &[u8]| serde_json::from_slice::<Value>(raw).unwrap();
        if !cfg!(feature = "test-version") {
            assert_eq!(
                parse(&manifest()),
                parse(include_bytes!("../../contract/fixtures/manifest.json"))
            );
        }
        assert_eq!(
            parse(&handle(
                include_bytes!("../../contract/fixtures/handle-input.json"),
                &fixture()
            )),
            parse(include_bytes!("../../contract/fixtures/handle-output.json"))
        );
        assert_eq!(
            send(
                json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
                &fixture()
            ),
            parse(include_bytes!(
                "../../contract/fixtures/handle-accepted.json"
            ))
        );
    }

    #[test]
    fn negotiates_the_only_supported_version() {
        let reply = request(
            "initialize",
            json!({"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}),
        );
        assert_eq!(reply["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(reply["result"]["capabilities"], json!({"tools": {}}));
        assert_eq!(
            request("initialize", json!({}))["error"]["code"],
            INVALID_PARAMS
        );
    }

    #[test]
    fn initialize_requires_a_complete_client_info() {
        for (info, valid) in [
            (
                json!({"name":"t","version":"1","title":"T","icons":[]}),
                true,
            ),
            (json!({}), false),
            (json!({"name":"t"}), false),
            (json!({"version":"1"}), false),
            (json!({"name":5,"version":"1"}), false),
            (json!({"name":"t","version":null}), false),
            (json!("t"), false),
            (json!([]), false),
        ] {
            let reply = request(
                "initialize",
                json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":info}),
            );
            let code = &reply["error"]["code"];
            assert_eq!(code.is_null(), valid, "{info}");
            assert!(valid || *code == INVALID_PARAMS);
        }
    }

    #[test]
    fn initialize_requires_well_formed_capabilities() {
        for (capabilities, valid) in [
            (json!({}), true),
            (
                json!({"roots":{"listChanged":true},"sampling":{},"tasks":{}}),
                true,
            ),
            (json!({"fromTheFuture":true}), true),
            (json!({"roots":false}), false),
            (json!({"sampling":{},"elicitation":null}), false),
            (json!({"experimental":[]}), false),
            (json!([]), false),
            (json!("roots"), false),
        ] {
            let reply = request(
                "initialize",
                json!({"protocolVersion":"2025-11-25","capabilities":capabilities,"clientInfo":{"name":"t","version":"1"}}),
            );
            assert_eq!(reply["error"].is_null(), valid, "{capabilities}");
        }
    }

    #[test]
    fn meta_is_checked_in_every_request() {
        for (meta, valid) in [
            (json!({}), true),
            (
                json!({"progressToken":"a","any.key/x":[1,{"b":null}]}),
                true,
            ),
            (json!({"progressToken":7}), true),
            (json!({"progressToken":{}}), false),
            (json!({"progressToken":null}), false),
            (json!(5), false),
            (json!([]), false),
            (json!("x"), false),
            (json!(null), false),
        ] {
            for (method, mut params) in [
                ("ping", json!({})),
                ("tools/list", json!({})),
                ("tools/call", json!({"name":TOOL})),
                (
                    "initialize",
                    json!({"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}),
                ),
            ] {
                params["_meta"] = meta.clone();
                let reply = request(method, params);
                assert_eq!(reply["error"].is_null(), valid, "{method} {meta}");
            }
        }
    }

    #[test]
    fn reports_protocol_errors() {
        for (method, params, code) in [
            ("nope", json!({}), METHOD_NOT_FOUND),
            ("ping", json!([]), INVALID_PARAMS),
            ("tools/list", json!({"cursor":"x"}), INVALID_PARAMS),
            ("ping", json!("text"), INVALID_PARAMS),
            ("ping", json!(1.5), INVALID_PARAMS),
            (
                "initialize",
                json!({"protocolVersion":1,"capabilities":{},"clientInfo":{}}),
                INVALID_PARAMS,
            ),
            ("tools/call", json!({}), INVALID_PARAMS),
            ("tools/call", json!({"name":5}), INVALID_PARAMS),
            ("tools/call", json!({"name":"reboot"}), INVALID_PARAMS),
            (
                "tools/call",
                json!({"name":TOOL,"arguments":{"room":1}}),
                INVALID_PARAMS,
            ),
            (
                "tools/call",
                json!({"name":TOOL,"arguments":null}),
                INVALID_PARAMS,
            ),
        ] {
            assert_eq!(request(method, params)["error"]["code"], code, "{method}");
        }
    }

    #[test]
    fn a_malformed_message_keeps_its_id() {
        let raw = |message: &str| {
            let input =
                format!(r#"{{"protocol_version":"{PROTOCOL_VERSION}","message":{message}}}"#);
            serde_json::from_slice::<Value>(&handle(input.as_bytes(), &fixture())).unwrap()
        };
        for method in ["5", "null", "{}", "[]", "true"] {
            let reply = raw(&format!(r#"{{"jsonrpc":"2.0","id":1,"method":{method}}}"#));
            assert_eq!(reply["message"]["id"], 1, "{method}");
            assert_eq!(reply["message"]["error"]["code"], INVALID_REQUEST);
            // Without an id there is nobody to answer.
            let reply = raw(&format!(r#"{{"jsonrpc":"2.0","method":{method}}}"#));
            assert_eq!(reply, json!({"type":"accepted"}), "{method}");
        }
        // Of a repeated key the last one counts.
        let reply = raw(r#"{"jsonrpc":"2.0","id":1,"id":2,"method":"nope","method":"ping"}"#);
        assert_eq!(
            reply["message"],
            json!({"jsonrpc":"2.0","id":2,"result":{}})
        );
    }

    #[test]
    fn unknown_fields_are_skipped_whatever_they_hold() {
        let deep =
            serde_json::from_str::<Value>(&format!("{}{}", "[".repeat(120), "]".repeat(120)));
        let reply = request(
            "tools/call",
            json!({"_meta":{"a":[1,{"b":null}],"deep":deep.unwrap()},"name":TOOL,"task":{"ttl":1000}}),
        );
        assert_eq!(reply["result"]["isError"], false);
        // A client's response is taken without an answer.
        let reply = send(json!({"jsonrpc":"2.0","id":1,"result":{}}), &fixture());
        assert_eq!(reply, json!({"type":"accepted"}));
    }

    #[test]
    fn device_failures_are_tool_errors_without_data() {
        for problem in [DeviceError::Denied, DeviceError::Unavailable] {
            let reply = send(
                json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":TOOL}}),
                &Fake(Err(problem)),
            );
            let result = &reply["message"]["result"];
            assert_eq!(result["isError"], true);
            assert!(result.get("structuredContent").is_none());
        }
    }

    #[test]
    fn schema_covers_exactly_the_device_fields() {
        let tool = tool();
        let info = serde_json::to_value(fixture().0.unwrap()).unwrap();
        let fields: Vec<_> = info.as_object().unwrap().keys().collect();
        let schema: Vec<_> = tool["outputSchema"]["properties"]
            .as_object()
            .unwrap()
            .keys()
            .collect();
        assert_eq!(fields, schema);
        assert_eq!(tool["annotations"]["readOnlyHint"], true);
    }

    #[test]
    fn declines_russian_seconds() {
        let text = |uptime_s| {
            describe(&DeviceInfo {
                uptime_s,
                ..fixture().0.unwrap()
            })
        };
        for (seconds, expected) in [
            (1, "1 секунду"),
            (11, "11 секунд"),
            (22, "22 секунды"),
            (112, "112 секунд"),
            (120, "120 секунд"),
        ] {
            assert!(text(seconds).ends_with(&format!(" {expected}.")));
        }
    }
}
