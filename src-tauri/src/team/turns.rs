//! Live automatic turns have a different lifetime from task leases and
//! SQLite wake reservations. A task may span multiple turns and a mailbox
//! turn may have no task. The ACP turn owns its slot through approval, stop,
//! failure or normal completion. No lock is held across IPC or a DB read.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

type Active = HashMap<String, HashSet<String>>;

fn slots() -> &'static Mutex<Active> {
    static SLOTS: OnceLock<Mutex<Active>> = OnceLock::new();
    SLOTS.get_or_init(Mutex::default)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Unavailable {
    Full,
    MemberBusy,
}

#[derive(Debug)]
pub struct TurnPermit {
    team: String,
    member: String,
}

impl TurnPermit {
    pub(crate) fn acquire(team: &str, member: &str, limit: u32) -> Result<Self, Unavailable> {
        let mut active = slots().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(members) = active.get(team) {
            if members.len() >= limit as usize {
                return Err(Unavailable::Full);
            }
            if members.contains(member) {
                return Err(Unavailable::MemberBusy);
            }
        } else if limit == 0 {
            return Err(Unavailable::Full);
        }
        let permit = Self {
            team: team.to_owned(),
            member: member.to_owned(),
        };
        active
            .entry(permit.team.clone())
            .or_default()
            .insert(permit.member.clone());
        Ok(permit)
    }
}

impl Drop for TurnPermit {
    fn drop(&mut self) {
        let mut active = slots().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(members) = active.get_mut(&self.team) {
            members.remove(&self.member);
            if members.is_empty() {
                active.remove(&self.team);
            }
        }
    }
}
