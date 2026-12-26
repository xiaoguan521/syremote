//! Direct HTTP/1.1 client for the Tailscale daemon LocalAPI over the isolated
//! Windows Named Pipe or Unix Domain Socket. Avoids spawning `tailscale` CLI
//! subprocesses on high-frequency status/quota polling.

use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

pub async fn fetch_status_json(socket_path: &str, timeout: Duration) -> Result<String, String> {
    get_json(socket_path, "/localapi/v0/status", timeout).await
}

pub async fn get_json(socket_path: &str, path: &str, timeout: Duration) -> Result<String, String> {
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: local-tailscaled.sock\r\nUser-Agent: SyRemote-LocalAPI\r\nConnection: close\r\n\r\n"
    );

    let raw = tokio::time::timeout(timeout, send_raw(socket_path, request.as_bytes()))
        .await
        .map_err(|_| format!("LocalAPI request timed out after {}s", timeout.as_secs()))??;

    parse_http_response(&raw)
}

#[cfg(target_os = "windows")]
async fn send_raw(socket_path: &str, request: &[u8]) -> Result<Vec<u8>, String> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let mut pipe = ClientOptions::new()
        .open(socket_path)
        .map_err(|e| format!("failed to open LocalAPI pipe {socket_path}: {e}"))?;

    pipe.write_all(request)
        .await
        .map_err(|e| format!("LocalAPI write failed: {e}"))?;
    pipe.flush()
        .await
        .map_err(|e| format!("LocalAPI flush failed: {e}"))?;

    read_bounded(&mut pipe).await
}

#[cfg(unix)]
async fn send_raw(socket_path: &str, request: &[u8]) -> Result<Vec<u8>, String> {
    use tokio::net::UnixStream;

    let mut stream = UnixStream::connect(socket_path)
        .await
        .map_err(|e| format!("failed to connect LocalAPI socket {socket_path}: {e}"))?;

    stream
        .write_all(request)
        .await
        .map_err(|e| format!("LocalAPI write failed: {e}"))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("LocalAPI flush failed: {e}"))?;

    read_bounded(&mut stream).await
}

async fn read_bounded<R: tokio::io::AsyncRead + Unpin>(reader: &mut R) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    loop {
        let n = reader
            .read(&mut chunk)
            .await
            .map_err(|e| format!("LocalAPI read failed: {e}"))?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > MAX_RESPONSE_BYTES {
            return Err("LocalAPI response exceeded 8 MiB safety limit".into());
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out)
}

pub fn parse_http_response(raw: &[u8]) -> Result<String, String> {
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "invalid HTTP response from LocalAPI (missing header terminator)".to_string())?;

    let header_str = std::str::from_utf8(&raw[..sep])
        .map_err(|_| "invalid UTF-8 in LocalAPI HTTP headers".to_string())?;
    let body_raw = &raw[sep + 4..];

    let mut lines = header_str.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "empty HTTP status line from LocalAPI".to_string())?;
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("malformed HTTP status line: {status_line}"))?;

    let mut is_chunked = false;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }

    let body_bytes = if is_chunked {
        decode_chunked(body_raw)?
    } else {
        body_raw.to_vec()
    };

    let body_text = String::from_utf8(body_bytes)
        .map_err(|_| "invalid UTF-8 in LocalAPI response body".to_string())?;

    if !(200..300).contains(&status_code) {
        return Err(format!(
            "LocalAPI HTTP {status_code}: {}",
            body_text.trim()
        ));
    }

    Ok(body_text)
}

pub fn decode_chunked(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut pos = 0;
    let mut out = Vec::with_capacity(input.len());

    while pos < input.len() {
        let rel_crlf = input[pos..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "malformed chunked response: missing chunk size CRLF".to_string())?;
        let size_line = std::str::from_utf8(&input[pos..pos + rel_crlf])
            .map_err(|_| "invalid UTF-8 in chunk size".to_string())?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid hex chunk size: {size_hex}"))?;

        pos += rel_crlf + 2;
        if size == 0 {
            break;
        }
        if pos + size + 2 > input.len() {
            return Err("truncated chunked response body".into());
        }
        out.extend_from_slice(&input[pos..pos + size]);
        pos += size;
        if &input[pos..pos + 2] != b"\r\n" {
            return Err("malformed chunked response: missing trailing CRLF".into());
        }
        pos += 2;
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_http_200_json() {
        let resp = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 27\r\n\r\n{\"BackendState\":\"Running\"}";
        let body = parse_http_response(resp).unwrap();
        assert_eq!(body, "{\"BackendState\":\"Running\"}");
    }

    #[test]
    fn parses_chunked_http_200_json() {
        let resp = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{\"BackendState\":\r\na\r\n\"Running\"}\r\n0\r\n\r\n";
        let body = parse_http_response(resp).unwrap();
        assert_eq!(body, "{\"BackendState\":\"Running\"}");
    }

    #[test]
    fn rejects_non_2xx_status() {
        let resp = b"HTTP/1.1 500 Internal Server Error\r\n\r\nboom";
        let err = parse_http_response(resp).unwrap_err();
        assert!(err.contains("HTTP 500"));
        assert!(err.contains("boom"));
    }
}
