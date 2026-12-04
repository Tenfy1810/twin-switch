//! 选号探针：用**真实本机数据**打印「解析作用域 → 池子快照 → 每种策略会选谁」。
//!
//! 只读（snapshot / preview / pick_key 都不发请求、不写盘），用来回答
//! 「为什么这条模型总是打到同一个号」。跑法：
//! `cargo run --example route_probe -- GLM-5.3-Flash`

use wb_switch_core::modules::gateway_pool;
use wb_switch_core::modules::gateway_routing::{self, CreditPolicy};

fn main() {
    let model = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "GLM-5.3-Flash".to_string());

    println!("== 模型: {model}");
    let scopes = gateway_pool::resolve_scopes(&model);
    println!("== 解析作用域: {scopes:?}");

    let snap = gateway_pool::snapshot();
    println!("== 池子共 {} 条：", snap.len());
    for e in &snap {
        println!(
            "  {:<24} usable={:<5} remain={:>10} expires={:<13} cooldown={:<10} label={}",
            e.key,
            e.usable,
            match e.remaining {
                Some(v) => format!("{v:.1}"),
                None => "None".into(),
            },
            match e.expires_at {
                Some(t) => fmt_ms(t),
                None => "None".into(),
            },
            e.cooldown_until.map(fmt_ms).unwrap_or_else(|| "-".into()),
            e.label,
        );
    }

    let pre = gateway_pool::preview(&model).unwrap_or_else(|e| {
        println!("== preview 失败: {e}");
        std::process::exit(1);
    });
    println!("== preview.picked: {:?}", pre.picked.as_ref().map(|p| &p.key));

    let urgency = pre.picked.as_ref().map(|p| p.key.clone());
    let pk = gateway_routing::pick_key(CreditPolicy::Strict, None, None, None, urgency);
    println!("== pick_key[strict] 从紧迫度取: {pk:?}");
}

/// 毫秒 → 本地时间字符串（没值就原样返回）。
fn fmt_ms(ms: i64) -> String {
    // 简单本地化：借 chrono（core 已依赖）。
    chrono::DateTime::from_timestamp(ms / 1000, 0)
        .map(|t| t.with_timezone(&chrono::Local).format("%m-%d %H:%M").to_string())
        .unwrap_or_else(|| format!("{ms}"))
}
