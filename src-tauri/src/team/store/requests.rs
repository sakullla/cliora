//! A helper can time out after SQLite committed but before it received the
//! generated IDs. Retrying a named request must not enqueue work twice.
//! Persist only hashes and result IDs, in the same transaction as the write.

use super::*;
use crate::team::ipc::{MemberTokenGrant, TeamIpcOperation};
use sha2::{Digest, Sha256};

pub(in crate::team) struct Request<'a> {
    grant: &'a MemberTokenGrant,
    request_hash: [u8; 32],
    payload_hash: [u8; 32],
}

impl<'a> Request<'a> {
    pub(in crate::team) fn from_operation(
        grant: &'a MemberTokenGrant,
        op: &TeamIpcOperation,
    ) -> Result<Option<Self>, String> {
        let key = match op {
            TeamIpcOperation::CreateTasks {
                request_id: Some(key),
                ..
            }
            | TeamIpcOperation::SendMessage {
                request_id: Some(key),
                ..
            } => key,
            _ => return Ok(None),
        };
        if key.is_empty()
            || key.len() > 96
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
        {
            return Err("requestId 需为 1 到 96 个英文字母、数字或 -_.:".into());
        }
        Ok(Some(Self {
            grant,
            request_hash: Sha256::digest(key.as_bytes()).into(),
            payload_hash: Sha256::digest(serde_json::to_vec(op).map_err(|e| e.to_string())?).into(),
        }))
    }

    pub(super) fn existing<T: serde::de::DeserializeOwned>(
        &self,
        tx: &Connection,
        team_id: &str,
        actor: Option<&str>,
    ) -> Result<Option<T>, String> {
        // The caller verified the actor's membership in this transaction.
        if team_id != self.grant.team_id || actor != Some(self.grant.member_id.as_str()) {
            return Err("请求成员不属于当前团队".into());
        }
        let row = tx
            .query_row(
                "SELECT payload_hash, result_ids FROM agent_team_requests
             WHERE member_id = ?1 AND request_hash = ?2",
                params![self.grant.member_id, self.request_hash.as_slice()],
                |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((hash, ids)) = row else {
            return Ok(None);
        };
        if hash != self.payload_hash {
            return Err("requestId 已用于不同内容，请为新操作使用新 ID".into());
        }
        serde_json::from_str(&ids)
            .map(Some)
            .map_err(|_| "团队操作回执不可读".into())
    }

    pub(super) fn record<T: Serialize>(&self, tx: &Connection, ids: &T) -> Result<(), String> {
        let result = serde_json::to_string(ids).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO agent_team_requests (member_id, request_hash, payload_hash, result_ids)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                self.grant.member_id,
                self.request_hash.as_slice(),
                self.payload_hash.as_slice(),
                result
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}
