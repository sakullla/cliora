//! Read-only lease preview shared by the desktop and one dispatch pass.
//! A positive match skips a futile write transaction. The actual claim always
//! checks current leases again under the SQLite writer lock.

use super::*;

#[derive(Default)]
pub(in crate::team) struct LeaseIndex {
    roots: HashMap<String, Vec<(TeamLeaseRecord, dag::PathScope)>>,
}

impl LeaseIndex {
    pub(in crate::team) fn load(db: &Database, team: &str) -> Result<Self, String> {
        let mut index = Self::default();
        index.extend(db.with_connection(|conn| list_active_leases_conn(conn, team))?);
        Ok(index)
    }

    pub(in crate::team) fn extend(&mut self, leases: impl IntoIterator<Item = TeamLeaseRecord>) {
        for lease in leases {
            let root = dag::normalize_worktree_root(&lease.worktree_root);
            let scope = dag::prepare_scope(&lease.path_pattern);
            self.roots.entry(root).or_default().push((lease, scope));
        }
    }

    pub(in crate::team) fn is_empty(&self) -> bool {
        self.roots.is_empty()
    }

    pub(in crate::team) fn first<'a, 'p>(
        &'a self,
        worktree: &str,
        task: &str,
        paths: &'p [String],
    ) -> Option<(&'a TeamLeaseRecord, &'p str)> {
        if paths.is_empty() || self.roots.is_empty() {
            return None;
        }
        let active = self.roots.get(&dag::normalize_worktree_root(worktree))?;
        for path in paths {
            let scope = dag::prepare_scope(path);
            if let Some((lease, _)) = active
                .iter()
                .find(|(lease, other)| lease.task_id != task && dag::scopes_overlap(&scope, other))
            {
                return Some((lease, path));
            }
        }
        None
    }
}
