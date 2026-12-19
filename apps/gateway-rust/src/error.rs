use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use thiserror::Error;

use crate::types::Protocol;

#[derive(Debug, Error)]
pub enum GatewayError {
    #[error("{message}")]
    Http {
        status: StatusCode,
        error_type: &'static str,
        code: String,
        message: String,
    },

    #[error("configuration error: {0}")]
    Config(String),

    #[error("translation error: {0}")]
    Translation(String),

    #[error("upstream error ({status}): {message}")]
    Upstream {
        status: StatusCode,
        code: String,
        message: String,
    },

    #[error("backend error: {0}")]
    Backend(String),
}

impl GatewayError {
    pub fn unauthorized(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::UNAUTHORIZED,
            error_type: "authentication_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn forbidden(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::FORBIDDEN,
            error_type: "permission_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn bad_request(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::BAD_REQUEST,
            error_type: "invalid_request_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn payment_required(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::PAYMENT_REQUIRED,
            error_type: "insufficient_quota",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn rate_limited(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::TOO_MANY_REQUESTS,
            error_type: "rate_limit_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn unprocessable(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            error_type: "invalid_request_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn service_unavailable(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::SERVICE_UNAVAILABLE,
            error_type: "api_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn bad_gateway(code: &str, message: impl Into<String>) -> Self {
        Self::Http {
            status: StatusCode::BAD_GATEWAY,
            error_type: "api_error",
            code: code.to_string(),
            message: message.into(),
        }
    }

    pub fn from_budget_code(code: &str, detail: &str) -> Self {
        match code {
            "KEY_NOT_FOUND" | "KEY_MISMATCH" => {
                Self::unauthorized(code, format!("invalid virtual key: {detail}"))
            }
            "KEY_INACTIVE" | "KEY_EXPIRED" | "MODEL_NOT_ALLOWED" => {
                Self::forbidden(code, format!("access denied ({code}): {detail}"))
            }
            "RPM_EXCEEDED" | "TPM_EXCEEDED" => {
                Self::rate_limited(code, format!("rate limit exceeded ({code}): {detail}"))
            }
            "INSUFFICIENT_BALANCE" | "KEY_SPEND_CAP_EXCEEDED" => {
                Self::payment_required(code, format!("budget exceeded ({code}): {detail}"))
            }
            "INVALID_ARGUMENT" => Self::bad_request(code, detail),
            _ => Self::service_unavailable(code, detail),
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            GatewayError::Http { status, .. } => *status,
            GatewayError::Config(_) => StatusCode::INTERNAL_SERVER_ERROR,
            GatewayError::Translation(_) => StatusCode::BAD_REQUEST,
            GatewayError::Upstream { status, .. } => *status,
            GatewayError::Backend(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    pub fn code(&self) -> &str {
        match self {
            GatewayError::Http { code, .. } => code.as_str(),
            GatewayError::Config(_) => "CONFIG_ERROR",
            GatewayError::Translation(_) => "TRANSLATION_ERROR",
            GatewayError::Upstream { code, .. } => code.as_str(),
            GatewayError::Backend(_) => "BACKEND_ERROR",
        }
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            GatewayError::Http { error_type, .. } => error_type,
            GatewayError::Config(_) => "api_error",
            GatewayError::Translation(_) => "invalid_request_error",
            GatewayError::Upstream { status, .. } => match *status {
                StatusCode::UNAUTHORIZED => "authentication_error",
                StatusCode::FORBIDDEN => "permission_error",
                StatusCode::TOO_MANY_REQUESTS => "rate_limit_error",
                StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY => {
                    "invalid_request_error"
                }
                _ => "api_error",
            },
            GatewayError::Backend(_) => "api_error",
        }
    }

    pub fn into_protocol_response(self, protocol: Protocol) -> Response {
        let status = self.status();
        let code = self.code().to_string();
        let error_type = self.error_type();
        let message = self.to_string();

        let body = match protocol {
            Protocol::AnthropicMessages => json!({
                "type": "error",
                "error": {
                    "type": error_type,
                    "message": message,
                    "code": code
                }
            }),
            Protocol::OpenaiChat | Protocol::OpenaiResponses => json!({
                "error": {
                    "message": message,
                    "type": error_type,
                    "code": code
                }
            }),
        };

        (status, Json(body)).into_response()
    }
}

impl IntoResponse for GatewayError {
    fn into_response(self) -> Response {
        self.into_protocol_response(Protocol::OpenaiChat)
    }
}
