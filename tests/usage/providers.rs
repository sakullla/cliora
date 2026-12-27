use super::*;
use crate::usage::runtime::{self, BoundSecret, HelperInput};

fn preset(id: &str) -> UsagePreset {
    usage_presets().into_iter().find(|p| p.id == id).unwrap()
}
fn input(config: QueryConfig) -> HelperInput {
    let origin = config.targets[0].origin.clone();
    HelperInput {
        config,
        secrets: vec![BoundSecret {
            name: "api_key".into(),
            allowed_origins: vec![origin],
            value: "fixture-secret-not-a-real-key".into(),
        }],
    }
}

#[test]
fn builtin_dispatch_rejects_wrong_region_or_credential_before_http() {
    let mut request = input(preset("kimi-cn").config);
    request.secrets[0]
        .allowed_origins
        .push("https://api.kimi.ai".into());
    assert_eq!(
        runtime::execute(request).error.unwrap().code,
        UsageErrorCode::InvalidConfiguration
    );
    let mut request = input(preset("glm-cn").config);
    request
        .config
        .parameters
        .insert("region".into(), "global".into());
    assert_eq!(
        runtime::execute(request).error.unwrap().code,
        UsageErrorCode::InvalidConfiguration
    );
    let mut request = input(preset("minimax-cn-token-plan").config);
    request.secrets.clear();
    assert_eq!(
        runtime::execute(request).error.unwrap().code,
        UsageErrorCode::InvalidConfiguration
    );
}

