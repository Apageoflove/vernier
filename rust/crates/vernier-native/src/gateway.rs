use anyhow::{Context, Result, bail, ensure};
use reqwest::{
    Url,
    blocking::{Client, RequestBuilder},
    redirect,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read},
    time::Duration,
};

pub const DEFAULT: &str = "http://127.0.0.1:3425/v1";
const MAX: u64 = 8 * 1024 * 1024;
pub struct Gateway {
    url: String,
    client: Client,
    key: Option<String>,
}
#[derive(Default, Debug)]
pub struct Call {
    pub id: String,
    pub name: String,
    pub args: String,
}
#[derive(Default, Debug)]
pub struct Answer {
    pub text: String,
    pub calls: BTreeMap<u64, Call>,
    pub tokens: i64,
    pub stop: String,
}
impl Gateway {
    pub fn new(url: &str, key: Option<String>) -> Result<Self> {
        let parsed = Url::parse(url).map_err(|_| anyhow::anyhow!("网关地址格式无效"))?;
        ensure!(
            parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.fragment().is_none()
                && parsed.query().is_none(),
            "请单独提供密钥"
        );
        let local = matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        ensure!(
            parsed.scheme() == "https" || (local && parsed.scheme() == "http"),
            "仅允许本机 HTTP 或 HTTPS"
        );
        let mut builder = Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(300))
            .redirect(redirect::Policy::none());
        if local {
            builder = builder.no_proxy();
        }
        Ok(Self {
            url: parsed.as_str().trim_end_matches('/').to_owned(),
            client: builder.build()?,
            key,
        })
    }
    fn auth(&self, req: RequestBuilder) -> RequestBuilder {
        if let Some(k) = &self.key {
            req.bearer_auth(k)
        } else {
            req
        }
    }
    pub fn models(&self) -> Result<Vec<String>> {
        let resp = self
            .auth(self.client.get(format!("{}/models", self.url)))
            .timeout(Duration::from_secs(10))
            .send()?
            .error_for_status()?;
        ensure!(resp.status().is_success(), "模型目录响应异常");
        let doc: Value = serde_json::from_reader(resp.take(MAX))?;
        let mut ids = Vec::new();
        for row in doc["data"].as_array().context("模型目录缺少 data")? {
            if let Some(id) = row["id"].as_str().filter(|x| {
                !x.trim().is_empty() && x.len() < 512 && !x.chars().any(char::is_control)
            }) {
                ids.push(id.to_owned());
            }
        }
        ids.sort();
        ids.dedup();
        ensure!(!ids.is_empty(), "目录为空");
        Ok(ids)
    }
    pub fn request(
        &self,
        model_id: &str,
        msg: &[Value],
        tools: &[Value],
        part: &mut dyn FnMut(&str) -> Result<()>,
    ) -> Result<Answer> {
        ensure!(!model_id.trim().is_empty(), "请选择模型");
        let mut body = json!({"model":model_id,"messages":msg,"stream":true,"stream_options":{"include_usage":true}});
        if !tools.is_empty() {
            body["tools"] = json!(tools);
        }
        ensure!(
            serde_json::to_vec(&body)?.len() < 2_000_000,
            "请缩短输入或交接到新会话"
        );
        let resp = self
            .auth(self.client.post(format!("{}/chat/completions", self.url)))
            .json(&body)
            .send()?;
        ensure!(
            resp.status().is_success(),
            "网关返回 HTTP {}",
            resp.status()
        );
        let json = resp
            .headers()
            .get("content-type")
            .and_then(|s| s.to_str().ok())
            .is_some_and(|s| s.starts_with("application/json"));
        decode(resp, json, part)
    }
}
impl Answer {
    fn feed(&mut self, v: Value, part: &mut dyn FnMut(&str) -> Result<()>) -> Result<()> {
        ensure!(v.get("error").is_none(), "模型返回错误");
        if let Some(n) = v["usage"]["total_tokens"].as_i64() {
            self.tokens = n.max(0)
        }
        let Some(value) = v["choices"].get(0) else {
            return Ok(());
        };
        let delta = value.get("delta").unwrap_or(&value["message"]);
        if let Some(s) = delta["content"].as_str() {
            part(s)?;
            self.text.push_str(s);
        }
        if let Some(calls) = delta["tool_calls"].as_array() {
            for (i, c) in calls.iter().enumerate() {
                let idx = c["index"].as_u64().unwrap_or(i as u64);
                ensure!(idx < 16, "工具调用过多");
                let dst = self.calls.entry(idx).or_default();
                if let Some(s) = c["id"].as_str() {
                    ensure!(dst.id.is_empty() || dst.id == s, "重复工具编号");
                    dst.id = s.into();
                }
                let f = &c["function"];
                dst.name.push_str(f["name"].as_str().unwrap_or(""));
                dst.args.push_str(f["arguments"].as_str().unwrap_or(""));
                ensure!(
                    dst.args.len() <= 512 * 1024 && dst.name.len() < 100,
                    "参数过长"
                );
            }
        }
        if let Some(s) = value["finish_reason"].as_str() {
            self.stop = s.into();
        }
        Ok(())
    }
}
fn decode(
    input: impl Read,
    json: bool,
    part: &mut dyn FnMut(&str) -> Result<()>,
) -> Result<Answer> {
    let mut output = Answer::default();
    let mut stream = BufReader::new(input.take(MAX + 1));
    if json {
        output.feed(serde_json::from_reader(&mut stream)?, part)?;
    } else {
        let mut data = String::new();
        for line in (&mut stream).lines() {
            part("")?;
            let row = line?;
            if row.is_empty() {
                if data.is_empty() {
                    continue;
                }
                if data.trim() == "[DONE]" {
                    break;
                }
                output.feed(serde_json::from_str(&data)?, part)?;
                data.clear();
            } else if let Some(text) = row.strip_prefix("data:") {
                data.push_str(text.trim_start());
                data.push('\n');
            }
        }
        if !data.is_empty() && data.trim() != "[DONE]" {
            output.feed(serde_json::from_str(&data)?, part)?;
        }
    }
    ensure!(stream.get_ref().limit() > 0, "响应超限");
    match output.stop.as_str() {
        "tool_calls" => ensure!(!output.calls.is_empty(), "工具调用丢失"),
        "stop" => ensure!(
            output.calls.is_empty() && !output.text.trim().is_empty(),
            "回复为空或工具调用不完整"
        ),
        "length" => bail!("模型达到输出上限"),
        _ => bail!("网关未返回有效结束原因，当前回复不完整"),
    }
    let mut seen = std::collections::HashSet::new();
    for c in output.calls.values() {
        ensure!(
            !c.id.is_empty()
                && seen.insert(&c.id)
                && !c.name.is_empty()
                && serde_json::from_str::<Value>(&c.args)?.is_object(),
            "工具参数无效"
        );
    }
    Ok(output)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn url_rules() {
        for u in [
            "http://example.com",
            "https://a:b@example.com",
            "file:///x",
            "https://example.com/?k=v",
            "http://localhost.invalid",
        ] {
            assert!(Gateway::new(u, None).is_err());
        }
        assert!(Gateway::new(DEFAULT, None).is_ok());
    }
    #[test]
    fn strict_sse() -> Result<()> {
        let data = ": ping\r\n\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"测试\"}}]}\r\n\r\n";
        let end = "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: {\"choices\":[],\"usage\":{\"total_tokens\":31}}\n\ndata: [DONE]\n\n";
        let mut seen = String::new();
        assert!(decode(data.as_bytes(), false, &mut |_| Ok(())).is_err());
        let r = decode(format!("{data}{end}").as_bytes(), false, &mut |s| {
            seen += s;
            Ok(())
        })?;
        assert_eq!(r.text, "测试");
        assert_eq!(r.tokens, 31);
        assert_eq!(seen, r.text);
        assert!(decode(end.as_bytes(), false, &mut |_| Ok(())).is_err());
        Ok(())
    }
    #[test]
    fn split_arguments() -> Result<()> {
        let a = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"one","function":{"name":"read","arguments":"{\"path\":"}}]}}]});
        let b = json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a\"}"}}]},"finish_reason":"tool_calls"}]});
        let ans = decode(
            format!("data: {a}\n\ndata: {b}\n\n").as_bytes(),
            false,
            &mut |_| Ok(()),
        )?;
        assert_eq!(ans.calls[&0].args, r#"{"path":"a"}"#);
        assert!(decode(b.to_string().as_bytes(), true, &mut |_| Ok(())).is_err());
        Ok(())
    }
}
