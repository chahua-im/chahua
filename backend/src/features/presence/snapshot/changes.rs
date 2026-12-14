use tokio::sync::broadcast;

/// A committed social/privacy change that may change a viewer's current snapshot.
#[derive(Debug, Clone, Copy)]
pub enum PresenceChange {
    UserPolicy(i32),
    PairPolicy(i32, i32),
}

impl PresenceChange {
    pub fn affects(self, viewer_uid: i32, user_ids: &[i32]) -> bool {
        if user_ids.is_empty() {
            return false;
        }
        match self {
            Self::UserPolicy(uid) => viewer_uid == uid || user_ids.contains(&uid),
            Self::PairPolicy(a, b) => {
                (viewer_uid == a && user_ids.contains(&b))
                    || (viewer_uid == b && user_ids.contains(&a))
            }
        }
    }
}

pub type PresenceChanges = broadcast::Receiver<PresenceChange>;

/// Coalesce pending changes; a lagged receiver must recheck its personal scope.
pub fn take_pending_changes(
    changes: &mut PresenceChanges,
    viewer_uid: i32,
    user_ids: &[i32],
) -> bool {
    let mut refresh = false;
    loop {
        match changes.try_recv() {
            Ok(change) => refresh |= change.affects(viewer_uid, user_ids),
            Err(broadcast::error::TryRecvError::Lagged(_)) => refresh |= !user_ids.is_empty(),
            Err(_) => return refresh,
        }
    }
}

#[cfg(test)]
mod tests;
