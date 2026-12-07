use super::*;
use crate::{
    appstore::install::Runner,
    updater::{admin, download, gate, rollback, service, swap},
};

/// Downloads and extracted bundles wait here. `.noindex` keeps Spotlight, and so
/// LaunchServices, from registering an extracted app as a second copy.
pub(crate) const NATIVE_STAGING: &str = "native-staging.noindex";

/// Limits concurrent in-memory archive verification/extraction across background native prefetches
/// so up to `WINDOW` concurrent network downloads cannot buffer multiple 1 GiB archives in RAM at once.
pub(super) const NATIVE_PREFETCH_EXTRACT_LIMIT: usize = 1;

#[derive(Default)]
pub(super) struct NativeArchiveCoordinator {
    state: Mutex<HashMap<String, ArchiveEntry>>,
}

#[derive(Default)]
struct ArchiveEntry {
    foreground: usize,
    holder: Option<ArchiveHolder>,
}

#[derive(Clone)]
struct ArchiveHolder {
    task_id: String,
    is_foreground: bool,
    cancel: Arc<AtomicBool>,
    gate: Arc<tokio::sync::Mutex<()>>,
}

pub(super) struct ForegroundReservation {
    coordinator: Arc<NativeArchiveCoordinator>,
    key: String,
    active: bool,
}

impl Drop for ForegroundReservation {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Ok(mut state) = self.coordinator.state.lock()
            && let Some(entry) = state.get_mut(&self.key)
        {
            entry.foreground = entry.foreground.saturating_sub(1);
            if entry.foreground == 0 && entry.holder.is_none() {
                state.remove(&self.key);
            }
        }
    }
}

/// Exclusive ownership of a native archive cache key. Must be declared before `Stage` so `Stage`
/// (and its `Cache` flock) drops before this lease wakes the next waiter.
pub(super) struct ArchiveLease {
    coordinator: Arc<NativeArchiveCoordinator>,
    key: String,
    task_id: String,
    is_foreground: bool,
    gate: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for ArchiveLease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.coordinator.state.lock()
            && let Some(entry) = state.get_mut(&self.key)
        {
            if entry.holder.as_ref().is_some_and(|holder| {
                holder.task_id == self.task_id && holder.is_foreground == self.is_foreground
            }) {
                entry.holder = None;
            }
            if self.is_foreground {
                entry.foreground = entry.foreground.saturating_sub(1);
            }
            if entry.foreground == 0 && entry.holder.is_none() {
                state.remove(&self.key);
            }
        }
        // Release the gate only after clearing `holder` so any waking waiter sees the slot free.
        self.gate.take();
    }
}

impl NativeArchiveCoordinator {
    /// Register foreground priority for `key` before awaiting `task_id`'s own prefetch.
    /// Preempts any competing task's prefetch holding `key` and returns whether `task_id`'s
    /// own prefetch currently holds `key` (meaning it is actively warming the cache for us).
    pub(super) fn reserve_foreground(
        self: &Arc<Self>,
        key: &str,
        task_id: &str,
    ) -> Result<(ForegroundReservation, bool), AppError> {
        let mut state = self.state.lock().map_err(poison)?;
        let entry = state.entry(key.to_owned()).or_default();
        entry.foreground += 1;
        let own_prefetch_holds = match entry.holder.as_ref() {
            Some(holder) if !holder.is_foreground && holder.task_id == task_id => true,
            Some(holder) if !holder.is_foreground => {
                holder.cancel.store(true, Ordering::Release);
                false
            }
            _ => false,
        };
        Ok((
            ForegroundReservation {
                coordinator: self.clone(),
                key: key.to_owned(),
                active: true,
            },
            own_prefetch_holds,
        ))
    }

    /// Claim exclusive access for a foreground install, reusing an existing `ForegroundReservation`
    /// if already registered. Any competing prefetch for the same archive is preempted immediately
    /// and no new prefetch can acquire the key until this lease drops.
    pub(super) async fn acquire_foreground_with_reservation(
        self: &Arc<Self>,
        key: &str,
        task_id: &str,
        cancel: &Arc<AtomicBool>,
        notify: &Notify,
        existing: Option<ForegroundReservation>,
    ) -> Result<ArchiveLease, AppError> {
        let mut reservation = match existing {
            Some(existing) if existing.key == key => existing,
            other => {
                drop(other);
                let (res, _) = self.reserve_foreground(key, task_id)?;
                res
            }
        };
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
            }
            let wait_gate = {
                let mut state = self.state.lock().map_err(poison)?;
                let entry = state.entry(key.to_owned()).or_default();
                if let Some(holder) = entry.holder.as_ref() {
                    if !holder.is_foreground && holder.task_id != task_id {
                        holder.cancel.store(true, Ordering::Release);
                    }
                    Some(holder.gate.clone())
                } else {
                    let gate = Arc::new(tokio::sync::Mutex::new(()));
                    let guard = gate
                        .clone()
                        .try_lock_owned()
                        .map_err(|_| AppError::new("E_UNKNOWN", "archive_gate_lock"))?;
                    entry.holder = Some(ArchiveHolder {
                        task_id: task_id.to_owned(),
                        is_foreground: true,
                        cancel: cancel.clone(),
                        gate,
                    });
                    reservation.active = false;
                    return Ok(ArchiveLease {
                        coordinator: self.clone(),
                        key: key.to_owned(),
                        task_id: task_id.to_owned(),
                        is_foreground: true,
                        gate: Some(guard),
                    });
                }
            };
            if let Some(wait_gate) = wait_gate {
                tokio::select! {
                    guard = wait_gate.lock() => {
                        drop(guard);
                    }
                    _ = notify.notified() => {
                        if cancel.load(Ordering::Acquire) {
                            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
                        }
                    }
                }
            }
        }
    }

    /// Claim exclusive access for a background prefetch. Always yields to waiting or active
    /// foreground installs and serializes duplicate prefetches of the same archive without `E_BUSY`.
    pub(super) async fn acquire_prefetch(
        self: &Arc<Self>,
        key: &str,
        task_id: &str,
        cancel: &Arc<AtomicBool>,
    ) -> Result<ArchiveLease, AppError> {
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
            }
            let wait_gate = {
                let mut state = self.state.lock().map_err(poison)?;
                let entry = state.entry(key.to_owned()).or_default();
                if entry.foreground > 0 || entry.holder.is_some() {
                    entry.holder.as_ref().map(|holder| holder.gate.clone())
                } else {
                    let gate = Arc::new(tokio::sync::Mutex::new(()));
                    let guard = gate
                        .clone()
                        .try_lock_owned()
                        .map_err(|_| AppError::new("E_UNKNOWN", "archive_gate_lock"))?;
                    entry.holder = Some(ArchiveHolder {
                        task_id: task_id.to_owned(),
                        is_foreground: false,
                        cancel: cancel.clone(),
                        gate,
                    });
                    return Ok(ArchiveLease {
                        coordinator: self.clone(),
                        key: key.to_owned(),
                        task_id: task_id.to_owned(),
                        is_foreground: false,
                        gate: Some(guard),
                    });
                }
            };
            if let Some(wait_gate) = wait_gate {
                let waiting = wait_gate.lock();
                tokio::pin!(waiting);
                loop {
                    if cancel.load(Ordering::Acquire) {
                        return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
                    }
                    tokio::select! {
                        guard = &mut waiting => {
                            drop(guard);
                            break;
                        }
                        _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                    }
                }
            } else {
                // Foreground intent is registered and about to take the holder slot; back off briefly.
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }
}

/// Reserves disk space for native download caches and private stage copies within `CACHE_BUDGET`.
/// Parallel prefetches cannot exceed the budget even when all active archives are flock-locked.
pub(super) struct NativeDiskBudget {
    capacity: u64,
    state: Mutex<BudgetState>,
    notify: Notify,
}

#[derive(Default)]
struct BudgetState {
    next_id: u64,
    foreground_waiters: usize,
    leases: Vec<BudgetEntry>,
}

struct BudgetEntry {
    id: u64,
    archive_key: String,
    is_foreground: bool,
    bytes: u64,
    cancel: Option<Arc<AtomicBool>>,
}

pub(super) struct BudgetLease {
    budget: Arc<NativeDiskBudget>,
    id: u64,
}

impl BudgetLease {
    /// Release the stage-copy half of a prefetch reservation once `Stage` has dropped, keeping
    /// only the verified cached archive's bytes reserved until install or cancellation.
    pub(super) fn shrink(&self, new_bytes: u64) {
        if let Ok(mut state) = self.budget.state.lock()
            && let Some(entry) = state.leases.iter_mut().find(|entry| entry.id == self.id)
        {
            entry.bytes = new_bytes.min(entry.bytes);
            entry.cancel = None;
        }
        self.budget.notify.notify_waiters();
    }
}

impl Drop for BudgetLease {
    fn drop(&mut self) {
        if let Ok(mut state) = self.budget.state.lock() {
            state.leases.retain(|entry| entry.id != self.id);
        }
        self.budget.notify.notify_waiters();
    }
}

struct ForegroundBudgetGuard {
    budget: Arc<NativeDiskBudget>,
}

impl Drop for ForegroundBudgetGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.budget.state.lock() {
            state.foreground_waiters = state.foreground_waiters.saturating_sub(1);
        }
        self.budget.notify.notify_waiters();
    }
}

impl NativeDiskBudget {
    pub(super) fn new(capacity: u64) -> Self {
        Self {
            capacity,
            state: Mutex::new(BudgetState::default()),
            notify: Notify::new(),
        }
    }

    pub(super) fn capacity(&self) -> u64 {
        self.capacity
    }

    pub(super) fn prune_snapshot(&self) -> Result<crate::updater::transfer::BudgetPrune, AppError> {
        let state = self.state.lock().map_err(poison)?;
        let reserve = state
            .leases
            .iter()
            .fold(0u64, |acc, entry| acc.saturating_add(entry.bytes));
        let protected = state
            .leases
            .iter()
            .map(|entry| entry.archive_key.clone())
            .collect();
        Ok(crate::updater::transfer::BudgetPrune {
            reserve,
            capacity: self.capacity,
            protected,
        })
    }

    pub(super) async fn acquire_prefetch(
        self: &Arc<Self>,
        archive_key: &str,
        bytes: u64,
        cancel: &Arc<AtomicBool>,
    ) -> Result<BudgetLease, AppError> {
        if bytes > self.capacity {
            return Err(AppError::new("E_DOWNLOAD", "download_size_limit"));
        }
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
            }
            let notified = self.notify.notified();
            {
                let mut state = self.state.lock().map_err(poison)?;
                let used = state
                    .leases
                    .iter()
                    .fold(0u64, |acc, entry| acc.saturating_add(entry.bytes));
                if state.foreground_waiters == 0 && used.saturating_add(bytes) <= self.capacity {
                    state.next_id += 1;
                    let id = state.next_id;
                    state.leases.push(BudgetEntry {
                        id,
                        archive_key: archive_key.to_owned(),
                        is_foreground: false,
                        bytes,
                        cancel: Some(cancel.clone()),
                    });
                    return Ok(BudgetLease {
                        budget: self.clone(),
                        id,
                    });
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }

    fn begin_foreground_wait(self: &Arc<Self>) -> Result<ForegroundBudgetGuard, AppError> {
        let mut state = self.state.lock().map_err(poison)?;
        state.foreground_waiters += 1;
        Ok(ForegroundBudgetGuard {
            budget: self.clone(),
        })
    }

    fn try_acquire_foreground(
        self: &Arc<Self>,
        archive_key: &str,
        bytes: u64,
    ) -> Result<Option<BudgetLease>, AppError> {
        let mut state = self.state.lock().map_err(poison)?;
        let used = state
            .leases
            .iter()
            .fold(0u64, |acc, entry| acc.saturating_add(entry.bytes));
        if used.saturating_add(bytes) <= self.capacity {
            state.next_id += 1;
            let id = state.next_id;
            state.leases.push(BudgetEntry {
                id,
                archive_key: archive_key.to_owned(),
                is_foreground: true,
                bytes,
                cancel: None,
            });
            return Ok(Some(BudgetLease {
                budget: self.clone(),
                id,
            }));
        }
        // Preempt active background prefetches (newest first) so foreground never stalls on budget.
        let mut deficit = used.saturating_add(bytes).saturating_sub(self.capacity);
        for entry in state.leases.iter().rev() {
            if deficit == 0 {
                break;
            }
            if !entry.is_foreground
                && let Some(cancel) = &entry.cancel
            {
                cancel.store(true, Ordering::Release);
                deficit = deficit.saturating_sub(entry.bytes);
            }
        }
        Ok(None)
    }
}
#[derive(Default)]
pub(super) struct Runtime {
    pub store: Option<Runner>,
    pub admin: Option<Arc<dyn admin::Actions>>,
    #[cfg(test)]
    pub download_client: Option<reqwest::Client>,
}
fn completed() -> crate::brew::pty::Outcome {
    crate::brew::pty::Outcome {
        code: 0,
        canceled: false,
        #[cfg(test)]
        signal: None,
        parser: Default::default(),
    }
}
impl TaskQueue {
    pub(super) fn validate_native(
        &self,
        op: TaskOp,
        target: &TaskTarget,
        options: &TaskOptions,
    ) -> Result<bool, AppError> {
        let native = target.kind == TaskKind::Mas
            || (target.kind == TaskKind::App && matches!(op, TaskOp::Upgrade | TaskOp::Rollback));
        if !native {
            return Ok(false);
        }
        if options.plan_id.is_some()
            || options.item_ids.is_some()
            || options.zap
            || options.adopt
            || options.force
            || options.delete_mode.is_some()
        {
            return Err(AppError::new("E_INVALID_ARG", "native_install_options"));
        }
        if op == TaskOp::Rollback {
            let history = options
                .rollback_of
                .as_deref()
                .ok_or_else(|| AppError::new("E_INVALID_ARG", "rollback_options"))?;
            let plan = self.rollback_plan(history)?;
            if plan.app_id != target.token || options.source != Some(plan.source) {
                return Err(AppError::new("E_INVALID_ARG", "rollback_options"));
            }
            return Ok(true);
        }
        if target.kind == TaskKind::Mas {
            if !matches!(op, TaskOp::Install | TaskOp::Upgrade)
                || options.source.is_some_and(|s| s != UpdateSource::Mas)
            {
                return Err(AppError::new("E_INVALID_ARG", "mas_task_operation"));
            }
            let id = target
                .token
                .parse::<u64>()
                .ok()
                .filter(|id| crate::appstore::valid_adam_id(*id) && id.to_string() == target.token)
                .ok_or_else(|| AppError::new("E_INVALID_ARG", "adam_id"))?;
            let _ = id;
            if self.native_runtime.lock().map_err(poison)?.store.is_none() {
                Runner::native()?;
            }
        } else {
            let source = options
                .source
                .ok_or_else(|| AppError::new("E_INVALID_ARG", "update_source_required"))?;
            if !matches!(
                source,
                UpdateSource::Sparkle
                    | UpdateSource::Electron
                    | UpdateSource::Github
                    | UpdateSource::Vendor
            ) {
                return Err(crate::updater::not_implemented(
                    "update_source_not_available",
                ));
            }
            let candidate = self.updater.candidate(&target.token, source)?;
            candidate.item.task_target()?;
            candidate.validate_identity()?;
            candidate.validate_unsigned_confirmation(options.unsigned_update.as_deref())?;
            let app = self.uninstall_engine.app(&target.token)?;
            if candidate.expected_team.as_ref().is_some_and(|t| {
                app.app
                    .team_id
                    .as_ref()
                    .is_some_and(|old| !old.is_empty() && old != "not set" && old != t)
            }) {
                return Err(AppError::new(
                    "E_UPDATE_TEAM_MISMATCH",
                    "rule_team_mismatch",
                ));
            }
            if app.app.protected_reason.is_some() {
                return Err(AppError::new("E_PROTECTED", "protected_update_target"));
            }
        }
        Ok(true)
    }
    fn stage(&self) -> Result<download::Stage, AppError> {
        download::Stage::create(
            &self
                .uninstall_engine
                .admin_root()
                .with_file_name(NATIVE_STAGING),
        )
    }
    #[allow(clippy::too_many_arguments)]
    async fn prepare_native_download(
        &self,
        candidate: &service::Candidate,
        stage: &download::Stage,
        cancel: Arc<AtomicBool>,
        progress: download::ProgressSink,
        confirmation: Option<&str>,
        extract_limit: Option<&Arc<tokio::sync::Semaphore>>,
        budget_prune: Option<&crate::updater::transfer::BudgetPrune>,
    ) -> Result<(swap::SwapRequest, u64), AppError> {
        #[cfg(test)]
        let client = self
            .native_runtime
            .lock()
            .map_err(poison)?
            .download_client
            .clone();
        #[cfg(not(test))]
        let client: Option<reqwest::Client> = None;
        download::prepare_confirmed_with_limit(
            candidate,
            stage,
            cancel,
            progress,
            client.as_ref(),
            confirmation,
            extract_limit,
            budget_prune,
        )
        .await
    }
    fn planned_native_bytes(&self, candidate: &service::Candidate) -> Result<u64, AppError> {
        let single_max = crate::updater::transfer::MAXIMUM;
        let expected = match download::archive_expected_size(candidate) {
            Some(size) if size > single_max => {
                return Err(AppError::new("E_DOWNLOAD", "download_size_limit"));
            }
            Some(size) => size,
            None => single_max,
        };
        // Reserve space for both the locked cache archive and the private stage copy.
        Ok(expected.saturating_mul(2))
    }
    async fn acquire_foreground_budget(
        self: &Arc<Self>,
        task_id: &str,
        archive_key: &str,
        needed: u64,
        own_cached_budget: Option<BudgetLease>,
        cancel: &Arc<AtomicBool>,
        notify: &Notify,
    ) -> Result<BudgetLease, AppError> {
        if needed > self.native_budget.capacity() {
            return Err(AppError::new("E_DOWNLOAD", "download_size_limit"));
        }
        let _waiter = self.native_budget.begin_foreground_wait()?;
        // Release our own prefetch's cache-only reservation only after registering foreground wait
        // so no competing prefetch can claim these bytes or prune our verified cache in between.
        drop(own_cached_budget);
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
            }
            let notified = self.native_budget.notify.notified();
            if let Some(lease) = self
                .native_budget
                .try_acquire_foreground(archive_key, needed)?
            {
                return Ok(lease);
            }
            if self.evict_finished_prefetch_budget(task_id) {
                continue;
            }
            tokio::select! {
                _ = notified => {}
                _ = notify.notified() => {
                    if cancel.load(Ordering::Acquire) {
                        return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
        }
    }
    /// Download and verify a queued direct app update into the locked native download cache ahead of its turn.
    /// Dropping the temporary stage cleans up the extracted copy while keeping the verified archive for install.
    pub(super) async fn prefetch_native_app(
        self: &Arc<Self>,
        task: &Task,
        cancel: Arc<AtomicBool>,
    ) -> Result<(), AppError> {
        let target = task
            .target
            .as_ref()
            .ok_or_else(|| AppError::new("E_INVALID_ARG", "update_target"))?;
        let source = task
            .options
            .source
            .ok_or_else(|| AppError::new("E_INVALID_ARG", "update_source_required"))?;
        let candidate = {
            let updater = self.updater.clone();
            let token = target.token.clone();
            crate::blocking(move || updater.candidate(&token, source)).await?
        };
        let allow_quit = task.options.quit_running
            && !matches!(task.trigger, TaskTrigger::Schedule | TaskTrigger::Bundle);
        if !allow_quit {
            let app_path = candidate.app_path.clone();
            let control = self.app_control.clone();
            let is_running = crate::blocking(move || {
                Ok(control
                    .list()?
                    .iter()
                    .any(|p| p.path == app_path || p.path.starts_with(&app_path)))
            })
            .await?;
            if is_running {
                return Err(AppError::new(
                    "E_APP_RUNNING",
                    "app_running_before_prefetch",
                ));
            }
        }
        candidate.validate_unsigned_confirmation(task.options.unsigned_update.as_deref())?;
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        let archive_key = download::archive_cache_key(&candidate)?;
        let needed_bytes = self.planned_native_bytes(&candidate)?;
        // Strict lock order: archive lease -> disk budget lease -> stage (flock).
        let archive_lease = self
            .native_archives
            .acquire_prefetch(&archive_key, &task.id, &cancel)
            .await?;
        let budget_lease = self
            .native_budget
            .acquire_prefetch(&archive_key, needed_bytes, &cancel)
            .await?;
        let prune = self.native_budget.prune_snapshot()?;
        let stage = Arc::new(self.stage()?);
        let queue = self.clone();
        let id = task.id.clone();
        let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
        let progress: download::ProgressSink = Arc::new(move |progress| {
            let done = progress
                .bytes
                .zip(progress.total)
                .is_some_and(|(bytes, total)| bytes >= total);
            let should_emit = done
                || last_emit
                    .lock()
                    .map(|mut last| {
                        if last.elapsed() >= Duration::from_millis(200) {
                            *last = Instant::now();
                            true
                        } else {
                            false
                        }
                    })
                    .unwrap_or(true);
            if should_emit {
                queue.download_progress(&id, &[], progress)?;
            }
            Ok(())
        });
        let (_request, actual_bytes) = self
            .prepare_native_download(
                &candidate,
                &stage,
                cancel,
                progress,
                task.options.unsigned_update.as_deref(),
                Some(&self.native_extract_limit),
                Some(&prune),
            )
            .await?;
        // Release the stage copy & flock first, then shrink the budget to the verified cache size
        // alone and keep it attached to the prefetch slot until install or cancel.
        drop(stage);
        budget_lease.shrink(actual_bytes);
        self.store_prefetch_budget(&task.id, budget_lease);
        drop(archive_lease);
        Ok(())
    }
    pub(super) async fn execute_app_update(
        self: &Arc<Self>,
        task: &Task,
        cancel: Arc<AtomicBool>,
        notify: Arc<Notify>,
    ) -> Result<crate::brew::pty::Outcome, AppError> {
        let target = task
            .target
            .as_ref()
            .ok_or_else(|| AppError::new("E_INVALID_ARG", "update_target"))?;
        let source = task
            .options
            .source
            .ok_or_else(|| AppError::new("E_INVALID_ARG", "update_source_required"))?;
        let candidate = self.updater.candidate(&target.token, source)?;
        let mut own_cached_budget = self.take_prefetch_budget(&task.id);
        // Register foreground priority on the archive BEFORE awaiting our own prefetch. If another
        // queued task's prefetch already holds the archive, this preempts it immediately and aborts
        // our own waiting prefetch so `await_prefetch` never stalls behind the competing download.
        let foreground_reservation = match download::archive_cache_key(&candidate) {
            Ok(key) => {
                let (reservation, own_prefetch_holds) =
                    self.native_archives.reserve_foreground(&key, &task.id)?;
                if !own_prefetch_holds {
                    let _ = self.abort_prefetch(&task.id);
                }
                Some(reservation)
            }
            Err(_) => None,
        };
        if self.await_prefetch(&task.id, &cancel, &notify).await {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        own_cached_budget = own_cached_budget.or_else(|| self.take_prefetch_budget(&task.id));
        self.release_prefetch(&task.id);
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        let identity = Arc::new(crate::running_apps::Identity {
            paths: vec![candidate.app_path.clone()],
            bundle_ids: vec![],
            ..Default::default()
        });
        let mut reopen = crate::running_apps::prepare(
            identity.clone(),
            self.app_control.clone(),
            task.options.quit_running
                && !matches!(task.trigger, TaskTrigger::Schedule | TaskTrigger::Bundle),
            cancel.clone(),
            notify.clone(),
            Duration::from_secs(15),
        )
        .await
        .map_err(|mut error| {
            // Native updates must report refusal and timeout as an app still running.
            // Keep cancellation/check failures intact and preserve the diagnostic message.
            if error.code == "E_APP_QUIT_FAILED" {
                error.code = "E_APP_RUNNING".into();
            }
            error
        })?;
        candidate.validate_unsigned_confirmation(task.options.unsigned_update.as_deref())?;
        let archive_key = download::archive_cache_key(&candidate)?;
        let needed_bytes = self.planned_native_bytes(&candidate)?;
        // Strict lock order: archive lease -> disk budget lease -> stage (flock).
        let _archive_lease = self
            .native_archives
            .acquire_foreground_with_reservation(
                &archive_key,
                &task.id,
                &cancel,
                &notify,
                foreground_reservation,
            )
            .await?;
        let _budget_lease = self
            .acquire_foreground_budget(
                &task.id,
                &archive_key,
                needed_bytes,
                own_cached_budget,
                &cancel,
                &notify,
            )
            .await?;
        let prune = self.native_budget.prune_snapshot()?;
        let stage = Arc::new(self.stage()?);
        let queue = self.clone();
        let id = task.id.clone();
        let (mut request, _) = self
            .prepare_native_download(
                &candidate,
                &stage,
                cancel.clone(),
                Arc::new(move |progress| queue.progress(&id, &[], progress, true)),
                task.options.unsigned_update.as_deref(),
                None,
                Some(&prune),
            )
            .await?;
        crate::running_apps::prepare(
            identity.clone(),
            self.app_control.clone(),
            false,
            cancel.clone(),
            notify.clone(),
            Duration::ZERO,
        )
        .await?;
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        self.progress(
            &task.id,
            &[],
            &Progress {
                phase: Some(TaskPhase::Installing),
                percent: None,
                step_index: Some(2),
                from: Some(candidate.item.installed_version.clone()),
                to: Some(candidate.item.current_version.clone()),
                bytes: None,
                total: None,
                speed: None,
            },
            true,
        )?;
        let (os, arch) = service::system()?;
        let mut review = request.clone();
        let reviewed_candidate = candidate.clone();
        let consent = task.options.verification.clone();
        let (review_os, review_arch) = (os.clone(), arch.clone());
        let review_stage = stage.clone();
        request = crate::blocking(move || {
            crate::updater::unsigned::Approval::review(
                &reviewed_candidate,
                &mut review,
                consent.as_ref(),
                gate::Platform {
                    os: &review_os,
                    arch: &review_arch,
                },
            )
            .inspect_err(|error| {
                if !matches!(
                    error.code.as_str(),
                    "E_UPDATE_CONFIRMATION" | "E_UPDATE_VERIFY_UNAVAILABLE"
                ) && let Err(cleanup) = review_stage.discard_download()
                {
                    log::warn!("Rejected update cache cleanup failed: {}", cleanup.code);
                }
            })?;
            Ok(review)
        })
        .await?;
        let validation = request.clone();
        let validation_stage = stage.clone();
        crate::blocking(move || {
            validation_stage.validate(
                &validation,
                &gate::NativeInspector,
                gate::Platform {
                    os: &os,
                    arch: &arch,
                },
            )
        })
        .await?;
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        // Hold `read_gate` only across the mutating bundle swap / pkg install and candidate update so
        // downloading and verifying a native update never blocks queued Homebrew prefetches or reads.
        let _operation = self.read_gate.write().await;
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "update_canceled"));
        }
        crate::running_apps::prepare(
            identity,
            self.app_control.clone(),
            false,
            cancel.clone(),
            notify,
            Duration::ZERO,
        )
        .await?;
        let backup = if request.package.is_some() || service::requires_admin(&request.installed) {
            let requests = vec![admin::Request {
                id: task.id.clone(),
                action: if request.package.is_some() {
                    admin::Action::PkgInstall {
                        request: Box::new(request.clone()),
                    }
                } else {
                    admin::Action::AppSwap {
                        request: Box::new(request.clone()),
                    }
                },
            }];
            let results = self.run_native_admin(requests).await?;
            let result = results
                .into_iter()
                .find(|r| r.id == task.id)
                .ok_or_else(|| AppError::new("E_UNKNOWN", "admin_result_missing"))?;
            if let Some(error) = result.error {
                return Err(error);
            }
            result.backup
        } else {
            let request = request.clone();
            let (os, arch) = service::system()?;
            Some(
                crate::blocking(move || {
                    swap::apply(
                        &request,
                        &swap::Context {
                            inspector: &gate::NativeInspector,
                            files: &swap::NativeFiles,
                            os: &os,
                            arch: &arch,
                        },
                    )
                })
                .await?,
            )
        };
        if let Err(error) = stage.discard_download() {
            log::warn!("Completed update cache cleanup deferred: {}", error.code);
        }
        // Disk replacement is already committed. Auxiliary persistence or reopen
        // errors must not report an unrolled-back update as failed.
        if let Some(backup) = backup
            && let Err(error) = self.database.set_meta(&format!("update_backup:{}",task.id),&serde_json::json!({"appId":target.token,"path":backup,"fromVersion":candidate.item.installed_version,"toVersion":candidate.item.current_version}).to_string())
        { log::warn!("Update backup history could not be saved: {}", error.code); }
        let old_running = self
            .app_control
            .list()
            .map(|processes| {
                processes
                    .iter()
                    .any(|p| p.path.starts_with(&request.installed))
            })
            .unwrap_or(true);
        if let Err(error) = self.updater.installed(&target.token, old_running) {
            log::warn!("Update list refresh deferred: {}", error.code);
        }
        if task.options.reopen && !old_running {
            // The first attempt may have quit the app before requesting review.
            // Preserve the user's reopen choice on the confirmed retry.
            if reopen.is_empty() && task.options.verification.is_some() {
                reopen.push(request.installed.clone());
            }
            for path in reopen {
                if let Err(error) = self.app_control.reopen(&path) {
                    log::warn!("Updated app could not reopen: {}", error.code);
                }
            }
        }
        Ok(completed())
    }
    /// A local app's bundle path for a rollback; protected apps are refused.
    fn rollback_app(&self, id: &str) -> Result<PathBuf, AppError> {
        let record = self.uninstall_engine.app(id)?;
        if record.app.protected_reason.is_some() {
            return Err(AppError::new("E_PROTECTED", "protected_update_target"));
        }
        Ok(PathBuf::from(record.app.path))
    }
    pub(crate) fn rollback_plan(&self, history_id: &str) -> Result<rollback::Plan, AppError> {
        rollback::plan(&self.database, history_id, &|id| self.rollback_app(id))
    }
    /// History ids among `ids` whose update can be rolled back now.
    pub fn rollback_targets(&self, ids: &[String]) -> Result<Vec<String>, AppError> {
        rollback::available(&self.database, ids, &|id| self.rollback_app(id))
    }
    /// The Updates history's one-click rollback. Target and source come from the
    /// recorded update; a running app is asked to quit normally and reopened.
    pub fn enqueue_rollback(&self, history_id: &str) -> Result<String, AppError> {
        let plan = self.rollback_plan(history_id)?;
        let task = self.enqueue(
            TaskOp::Rollback,
            Some(TaskTarget {
                kind: TaskKind::App,
                token: plan.app_id,
            }),
            TaskOptions {
                source: Some(plan.source),
                rollback_of: Some(plan.history_id),
                quit_running: true,
                reopen: true,
                ..Default::default()
            },
            TaskTrigger::Manual,
        )?;
        // The queue returns an existing task for the same app instead of a second one.
        if task.op != TaskOp::Rollback {
            return Err(AppError::new("E_ROLLBACK_UNAVAILABLE", "task_active"));
        }
        Ok(task.id)
    }
    pub(super) async fn execute_app_rollback(
        self: &Arc<Self>,
        task: &Task,
        cancel: Arc<AtomicBool>,
        notify: Arc<Notify>,
    ) -> Result<crate::brew::pty::Outcome, AppError> {
        let _operation = self.read_gate.write().await;
        let history = task
            .options
            .rollback_of
            .as_deref()
            .ok_or_else(|| AppError::new("E_INVALID_ARG", "rollback_options"))?;
        let plan = self.rollback_plan(history)?;
        if task.target.as_ref().is_none_or(|t| t.token != plan.app_id) {
            return Err(AppError::new("E_INVALID_ARG", "rollback_options"));
        }
        let step = |phase, index| Progress {
            phase: Some(phase),
            percent: None,
            step_index: Some(index),
            from: Some(plan.current_version.clone()),
            to: Some(plan.restored_version.clone()),
            bytes: None,
            total: None,
            speed: None,
        };
        self.progress(&task.id, &[], &step(TaskPhase::Preparing, 1), true)?;
        let identity = Arc::new(crate::running_apps::Identity {
            paths: vec![plan.installed.clone()],
            bundle_ids: vec![],
            ..Default::default()
        });
        let reopen = crate::running_apps::prepare(
            identity,
            self.app_control.clone(),
            task.options.quit_running
                && !matches!(task.trigger, TaskTrigger::Schedule | TaskTrigger::Bundle),
            cancel.clone(),
            notify,
            Duration::from_secs(15),
        )
        .await
        .map_err(|mut error| {
            if error.code == "E_APP_QUIT_FAILED" {
                error.code = "E_APP_RUNNING".into();
            }
            error
        })?;
        if cancel.load(Ordering::Acquire) {
            return Err(AppError::new("E_INTERRUPTED", "rollback_canceled"));
        }
        self.progress(&task.id, &[], &step(TaskPhase::Installing, 2), true)?;
        let (os, arch) = service::system()?;
        let applied = plan.clone();
        crate::blocking(move || {
            rollback::apply(
                &applied,
                &gate::NativeInspector,
                &swap::NativeFiles,
                &os,
                &arch,
            )
        })
        .await?;
        // The bundle is already restored; bookkeeping errors must not report failure.
        if let Err(error) = rollback::finish(&self.database, &plan) {
            log::warn!("Rollback record could not be settled: {}", error.code);
        }
        if let Err(error) = self.updater.changed() {
            log::warn!("Update list refresh deferred: {}", error.code);
        }
        if task.options.reopen {
            for path in reopen {
                if let Err(error) = self.app_control.reopen(&path) {
                    log::warn!("Restored app could not reopen: {}", error.code);
                }
            }
        }
        Ok(completed())
    }
    async fn run_native_admin(
        &self,
        requests: Vec<admin::Request>,
    ) -> Result<Vec<admin::ResultItem>, AppError> {
        let fake = self.native_runtime.lock().map_err(poison)?.admin.clone();
        let engine = self.uninstall_engine.clone();
        crate::blocking(move || {
            if let Some(fake) = fake {
                fake.run(&requests)
            } else {
                crate::uninstall::execute::admin_batch_native(&engine, &requests)
            }
        })
        .await
    }
    pub(super) fn mas_batch(&self, first: &Task) -> Result<Vec<Task>, AppError> {
        let group = self
            .database
            .meta(&format!("{}{}", crate::db::MAS_BATCH_PREFIX, first.id))?;
        let Some(group) = group else {
            return Ok(vec![first.clone()]);
        };
        let mut tasks = self.tasks.lock().map_err(poison)?;
        let mut out = vec![first.clone()];
        for task in tasks.iter_mut().filter(|t| {
            t.state == TaskState::Queued
                && t.target.as_ref().is_some_and(|t| t.kind == TaskKind::Mas)
        }) {
            if self
                .database
                .meta(&format!("{}{}", crate::db::MAS_BATCH_PREFIX, task.id))?
                .as_deref()
                != Some(&group)
            {
                continue;
            }
            task.state = TaskState::Running;
            task.phase = Some(TaskPhase::Preparing);
            task.started_at = first.started_at;
            self.controls.lock().map_err(poison)?.insert(
                task.id.clone(),
                Control {
                    cancel: Arc::new(AtomicBool::new(false)),
                    notify: Arc::new(Notify::new()),
                },
            );
            self.database.save_task(task)?;
            (self.sink)(CoreEvent::Task(Box::new(task.clone())));
            out.push(task.clone());
        }
        Ok(out)
    }
    pub(super) async fn execute_mas_batch(
        self: &Arc<Self>,
        tasks: &[Task],
    ) -> Vec<Result<crate::brew::pty::Outcome, AppError>> {
        match self.download_mas_batch(tasks).await {
            Ok(results) => results,
            Err(error) => tasks.iter().map(|_| Err(error.clone())).collect(),
        }
    }
    async fn download_mas_batch(
        self: &Arc<Self>,
        tasks: &[Task],
    ) -> Result<Vec<Result<crate::brew::pty::Outcome, AppError>>, AppError> {
        let _operation = self.read_gate.write().await;
        let ids: Vec<u64> = tasks
            .iter()
            .map(|t| {
                t.target
                    .as_ref()
                    .and_then(|t| t.token.parse().ok())
                    .ok_or_else(|| AppError::new("E_INVALID_ARG", "adam_id"))
            })
            .collect::<Result<_, _>>()?;
        let products = self.appstore.lookup(ids.clone()).await?;
        for (task, id) in tasks.iter().zip(&ids) {
            let product = products
                .iter()
                .find(|a| a.adam_id == *id)
                .ok_or_else(|| AppError::new("E_MAS_REGION", "app_unavailable_in_region"))?;
            if task.op == TaskOp::Install && f64::from(product.price) > 0.0 {
                return Err(AppError::new("E_MAS_PAID", "paid_app_requires_store"));
            }
        }
        let mut reopen = BTreeMap::new();
        for (task, product) in tasks.iter().zip(ids.iter().map(|id| {
            products
                .iter()
                .find(|p| p.adam_id == *id)
                .expect("validated product")
        })) {
            let (cancel, notify) = self
                .controls
                .lock()
                .map_err(poison)?
                .get(&task.id)
                .map(|c| (c.cancel.clone(), c.notify.clone()))
                .ok_or_else(|| AppError::new("E_INTERRUPTED", "mas_task_canceled"))?;
            let paths = crate::running_apps::prepare(
                Arc::new(crate::running_apps::Identity {
                    bundle_ids: vec![product.bundle_id.clone()],
                    ..Default::default()
                }),
                self.app_control.clone(),
                task.options.quit_running && task.trigger == TaskTrigger::Manual,
                cancel,
                notify,
                Duration::from_secs(15),
            )
            .await?;
            if task.options.reopen {
                reopen.insert(task.id.clone(), paths);
            }
        }
        let runner = self
            .native_runtime
            .lock()
            .map_err(poison)?
            .store
            .clone()
            .map(Ok)
            .unwrap_or_else(Runner::native)?;
        let stage = self.stage()?;
        let canceled = Arc::new(AtomicBool::new(false));
        let monitor_cancel = canceled.clone();
        let queue = self.clone();
        let task_ids: Vec<_> = tasks.iter().map(|t| t.id.clone()).collect();
        let monitor = tokio::spawn(async move {
            loop {
                if queue.controls.lock().is_ok_and(|controls| {
                    task_ids.iter().any(|id| {
                        controls
                            .get(id)
                            .is_none_or(|c| c.cancel.load(Ordering::Acquire))
                    })
                }) {
                    monitor_cancel.store(true, Ordering::Release);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        });
        let queue = self.clone();
        let mapping: BTreeMap<_, _> = tasks
            .iter()
            .zip(&ids)
            .map(|(t, id)| (*id, t.id.clone()))
            .collect();
        let result = runner
            .download(
                tasks[0].op,
                &ids,
                &stage.path,
                canceled.clone(),
                Arc::new(move |id, phase, percent| {
                    queue.progress(
                        &mapping[&id],
                        &[],
                        &crate::appstore::progress::stage(phase, percent)?,
                        true,
                    )
                }),
            )
            .await;
        monitor.abort();
        let results = result?;
        let mut requests = vec![];
        let mut outcomes = vec![];
        for (task, result) in tasks.iter().zip(results) {
            if let Some(error) = result.error {
                if error.code == "E_INTERRUPTED"
                    && let Some(control) = self.controls.lock().map_err(poison)?.get(&task.id)
                {
                    control.cancel.store(true, Ordering::Release);
                }
                outcomes.push(Err(error));
                continue;
            }
            if let Some(mut request) = result.privileged {
                request.bundle_id = products
                    .iter()
                    .find(|p| p.adam_id == request.adam_id)
                    .map(|p| p.bundle_id.clone());
                requests.push(admin::Request {
                    id: task.id.clone(),
                    action: admin::Action::MasInstallPkg {
                        request: Box::new(request),
                    },
                });
            }
            outcomes.push(Ok(completed()));
        }
        if !requests.is_empty() {
            let batch_canceled = self.controls.lock().map_err(poison).map(|controls| {
                tasks.iter().any(|t| {
                    controls
                        .get(&t.id)
                        .is_none_or(|c| c.cancel.load(Ordering::Acquire))
                })
            })?;
            let results = if batch_canceled {
                for request in &requests {
                    if let Some(control) = self.controls.lock().map_err(poison)?.get(&request.id) {
                        control.cancel.store(true, Ordering::Release);
                    }
                }
                Err(AppError::new("E_INTERRUPTED", "mas_batch_canceled"))
            } else {
                self.run_native_admin(requests.clone()).await
            };
            for (task, outcome) in tasks
                .iter()
                .zip(&mut outcomes)
                .filter(|(t, _)| requests.iter().any(|r| r.id == t.id))
            {
                *outcome = match &results {
                    Err(error) => Err(error.clone()),
                    Ok(results) => results
                        .iter()
                        .find(|r| r.id == task.id)
                        .map(|r| r.error.clone().map_or_else(|| Ok(completed()), Err))
                        .unwrap_or_else(|| {
                            Err(AppError::new("E_MAS_ENGINE", "admin_result_missing"))
                        }),
                };
            }
        }
        for (task, outcome) in tasks.iter().zip(&outcomes) {
            if outcome.is_ok() {
                if let Some(paths) = reopen.get(&task.id) {
                    for path in paths {
                        if let Err(error) = self.app_control.reopen(path) {
                            log::warn!("Store app reopen deferred: {}", error.code);
                        }
                    }
                }
                if let Err(error) = self.progress(
                    &task.id,
                    &[],
                    &crate::appstore::progress::stage("done", Some(100.0))?,
                    true,
                ) {
                    log::warn!("Store task progress persistence deferred: {}", error.code);
                }
            }
        }
        Ok(outcomes)
    }
}

#[cfg(test)]
mod m4_tests {
    use super::*;
    #[tokio::test]
    async fn running_electron_refuses_before_staging_or_any_network_request() {
        use crate::uninstall::{
            Engine, EngineConfig,
            identity::{Identity, MetadataProbe, Receipt},
            rules::Roots,
        };
        use std::path::Path;
        struct Probe;
        impl MetadataProbe for Probe {
            fn identity(&self, _: &Path) -> Identity {
                Identity {
                    name: Some("Fixture".into()),
                    bundle_id: Some("test.app".into()),
                    version: Some("1.0.0".into()),
                    ..Default::default()
                }
            }
            fn receipts(&self, _: &Path) -> Vec<Receipt> {
                vec![]
            }
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("Applications/Fixture.app");
        std::fs::create_dir_all(path.join("Contents/Resources")).unwrap();
        std::fs::write(path.join("Contents/Info.plist"), r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.app</string></dict></plist>"#).unwrap();
        std::fs::write(
            path.join("Contents/Resources/app-update.yml"),
            "provider: generic\nurl: https://fixture.example/releases/\n",
        )
        .unwrap();
        let db = crate::db::Database::open(&root.join("db")).unwrap();
        let settings = Arc::new(RwLock::new(Settings::default()));
        let control = Arc::new(crate::running_apps::tests::FakeApps::default());
        control.refuse.store(true, Ordering::Release);
        control
            .processes
            .lock()
            .unwrap()
            .push(crate::running_apps::Process {
                pid: 42,
                path: path.clone(),
                bundle_id: "test.app".into(),
            });
        let engine = Engine::new(EngineConfig {
            database: db.clone(),
            settings: settings.clone(),
            sink: Arc::new(|_| {}),
            roots: Roots {
                home: root.clone(),
                applications: vec![root.join("Applications")],
                system_library: root.join("Library"),
                bins: vec![],
                receipts: root.join("receipts"),
                temporary: vec![],
                caskrooms: vec![],
            },
            control: control.clone(),
            probe: Arc::new(Probe),
            icon_cache: root.join("icons"),
            askpass: root.join("askpass"),
        });
        let app = engine.list().unwrap().remove(0);
        assert_eq!(app.updater, Some(UpdateSource::Electron));
        let item:OutdatedItem=serde_json::from_value(serde_json::json!({"kind":"cask","token":"","name":"Fixture","source":"electron","appId":app.id,"installedVersion":"1","currentVersion":"2","autoUpdates":true,"pinned":false,"ignored":false,"dependents":0,"major":false,"requiresAdmin":false,"running":true,"relaunchPending":false,"criticalUpdate":false})).unwrap();
        // There is deliberately no downloadable artifact; reaching download would return E_UPDATE_FEED.
        let candidate = service::Candidate {
            item,
            app_path: path.clone(),
            snapshot: crate::uninstall::rules::Snapshot::capture(&path).unwrap(),
            feed_item: None,
            artifact: None,
            public_key: None,
            expected_team: None,
            checked_at: 0,
        };
        db.set_meta(
            "native_update_candidates",
            &serde_json::to_string(&vec![candidate]).unwrap(),
        )
        .unwrap();
        let mut queue = TaskQueue::new(
            db.clone(),
            settings.clone(),
            root.join("logs"),
            root.join("askpass"),
            Arc::new(|_| {}),
        )
        .unwrap();
        let state = Arc::get_mut(&mut queue).unwrap();
        state.app_control = control.clone();
        state.updater = Arc::new(
            service::Service::new(db, engine.clone(), settings, Arc::new(|_| {})).unwrap(),
        );
        state.uninstall_engine = engine;
        for allow in [false, true] {
            let task:Task=serde_json::from_value(serde_json::json!({"id":"test","op":"upgrade","target":{"kind":"app","token":app.id},"options":{"source":"electron","quitRunning":allow},"trigger":"manual","state":"running","createdAt":0})).unwrap();
            let error = queue
                .execute_app_update(
                    &task,
                    Arc::new(AtomicBool::new(false)),
                    Arc::new(Notify::new()),
                )
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, "E_APP_RUNNING");
            assert!(
                !queue
                    .uninstall_engine
                    .admin_root()
                    .with_file_name(NATIVE_STAGING)
                    .exists()
            );
        }
        assert_eq!(control.quits.lock().unwrap().as_slice(), &[42]);
    }

    async fn tls_server(
        path: &std::path::Path,
        mode: &str,
    ) -> (tokio::process::Child, String, reqwest::Client) {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let script =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/updater/https.py");
        let mut process = tokio::process::Command::new("/usr/bin/python3")
            .args(["-I", "-u"])
            .arg(script)
            .arg(path)
            .arg(mode)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut line = String::new();
        tokio::time::timeout(
            Duration::from_secs(30),
            BufReader::new(process.stdout.take().unwrap()).read_line(&mut line),
        )
        .await
        .unwrap()
        .unwrap();
        let port: u16 = line.trim().parse().unwrap();
        let cert = reqwest::Certificate::from_pem(
            &std::fs::read(PathBuf::from(format!("{}.cert.pem", path.display()))).unwrap(),
        )
        .unwrap();
        let client = reqwest::Client::builder()
            .no_proxy()
            .tls_certs_only([cert])
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap();
        (
            process,
            format!("https://127.0.0.1:{port}/Fixture.zip"),
            client,
        )
    }

    fn write_test_bundle(path: &std::path::Path, version: &str) {
        std::fs::create_dir_all(path.join("Contents/MacOS")).unwrap();
        std::fs::create_dir_all(path.join("Contents/Resources")).unwrap();
        let info = plist::Value::Dictionary(
            [
                (
                    "CFBundleIdentifier".to_string(),
                    plist::Value::String("test.app".into()),
                ),
                (
                    "CFBundleShortVersionString".to_string(),
                    plist::Value::String(version.into()),
                ),
                (
                    "CFBundleVersion".to_string(),
                    plist::Value::String(version.into()),
                ),
                (
                    "CFBundleExecutable".to_string(),
                    plist::Value::String("fixture".into()),
                ),
            ]
            .into_iter()
            .collect(),
        );
        info.to_file_xml(path.join("Contents/Info.plist")).unwrap();
        std::fs::write(
            path.join("Contents/Resources/app-update.yml"),
            "provider: generic\nurl: https://fixture.example/releases/\n",
        )
        .unwrap();
        let executable = path.join("Contents/MacOS/fixture");
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64e"
        } else {
            "x86_64"
        };
        assert!(
            std::process::Command::new("/usr/bin/lipo")
                .args(["/usr/bin/true", "-thin", arch, "-output"])
                .arg(&executable)
                .status()
                .unwrap()
                .success()
        );
        let status = std::process::Command::new("/usr/bin/codesign")
            .arg("--remove-signature")
            .arg(&executable)
            .status()
            .unwrap();
        assert!(status.success());
    }

    fn zip_test_bundle(app: &std::path::Path) -> Vec<u8> {
        use std::io::{Cursor, Write};
        let mut zip = zip::ZipWriter::new(Cursor::new(vec![]));
        for name in [
            "Contents/Info.plist",
            "Contents/Resources/app-update.yml",
            "Contents/MacOS/fixture",
        ] {
            zip.start_file(
                format!("Fixture.app/{name}"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(&std::fs::read(app.join(name)).unwrap())
                .unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    struct NativePrefetchFixture {
        _dir: tempfile::TempDir,
        queue: Arc<TaskQueue>,
        app_id: String,
        unsigned_key: String,
        archive: PathBuf,
        control: Arc<crate::running_apps::tests::FakeApps>,
        app_path: PathBuf,
        _server: tokio::process::Child,
    }

    async fn native_prefetch_fixture(brew_scenario: &str, tls_mode: &str) -> NativePrefetchFixture {
        use crate::uninstall::{
            Engine, EngineConfig,
            identity::{Identity, MetadataProbe, Receipt},
            rules::Roots,
        };
        use base64::{Engine as _, engine::general_purpose::STANDARD};
        use sha2::{Digest, Sha512};
        use std::path::Path;
        struct Probe;
        impl MetadataProbe for Probe {
            fn identity(&self, _: &Path) -> Identity {
                Identity {
                    name: Some("Fixture".into()),
                    bundle_id: Some("test.app".into()),
                    version: Some("1.0.0".into()),
                    ..Default::default()
                }
            }
            fn receipts(&self, _: &Path) -> Vec<Receipt> {
                vec![]
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let installed = root.join("Applications/Fixture.app");
        let updated = root.join("source/Fixture.app");
        write_test_bundle(&installed, "1.0.0");
        write_test_bundle(&updated, "2.0.0");
        let bytes = zip_test_bundle(&updated);
        let archive = root.join("Fixture.zip");
        std::fs::write(&archive, &bytes).unwrap();
        let (server, url, client) = tls_server(&archive, tls_mode).await;

        let db = crate::db::Database::open(&root.join("db")).unwrap();
        let wrapper = root.join("brew");
        let fake_brew = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fake-brew/brew");
        std::fs::write(
            &wrapper,
            format!(
                r#"#!/usr/bin/python3 -I
import json, os, sys
if sys.argv[1:] == ['info', '--json=v2', '--installed']:
    print(json.dumps({{'casks': [{{'token': 'calibre', 'tap': 'homebrew/cask', 'version': '1', 'installed': '1'}}]}}))
else:
    os.execv({fake_brew:?}, [{fake_brew:?}] + sys.argv[1:])
"#
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let settings = Arc::new(RwLock::new(Settings {
            brew_path: Some(wrapper.to_string_lossy().into()),
            ..Settings::default()
        }));
        let control = Arc::new(crate::running_apps::tests::FakeApps::default());
        let engine = Engine::new(EngineConfig {
            database: db.clone(),
            settings: settings.clone(),
            sink: Arc::new(|_| {}),
            roots: Roots {
                home: root.clone(),
                applications: vec![root.join("Applications")],
                system_library: root.join("Library"),
                bins: vec![],
                receipts: root.join("receipts"),
                temporary: vec![],
                caskrooms: vec![],
            },
            control: control.clone(),
            probe: Arc::new(Probe),
            icon_cache: root.join("icons"),
            askpass: root.join("askpass"),
        });
        let app = engine.list().unwrap().remove(0);
        assert_eq!(app.updater, Some(UpdateSource::Electron));
        let artifact = crate::updater::release::Artifact {
            version: "2.0.0".into(),
            version_key: "CFBundleShortVersionString".into(),
            file: crate::updater::release::File {
                name: "Fixture.zip".into(),
                url,
                architecture: None,
                sha512: Some(STANDARD.encode(Sha512::digest(&bytes))),
                sha256: None,
                size: Some(bytes.len() as u64),
            },
        };
        let item: OutdatedItem = serde_json::from_value(serde_json::json!({
            "kind": "cask",
            "token": "",
            "name": "Fixture",
            "source": "electron",
            "appId": app.id,
            "bundleId": "test.app",
            "installedVersion": "1.0.0",
            "currentVersion": "2.0.0",
            "autoUpdates": true,
            "pinned": false,
            "ignored": false,
            "dependents": 0,
            "major": true,
            "requiresAdmin": false,
            "running": false,
            "relaunchPending": false,
            "criticalUpdate": false
        }))
        .unwrap();
        let mut candidate = service::Candidate {
            item,
            app_path: installed.clone(),
            snapshot: crate::uninstall::rules::Snapshot::capture(&installed).unwrap(),
            feed_item: None,
            artifact: Some(artifact),
            public_key: None,
            expected_team: None,
            checked_at: 0,
        };
        let unsigned_key = candidate.unsigned_key().unwrap();
        candidate.item.unsigned_update = Some(unsigned_key.clone());
        db.set_meta(
            "native_update_candidates",
            &serde_json::to_string(&vec![candidate]).unwrap(),
        )
        .unwrap();
        crate::running_apps::tests::cache_apps(&db, &["calibre"]);

        let mut queue = TaskQueue::new(
            db.clone(),
            settings.clone(),
            root.join("logs"),
            root.join("askpass"),
            Arc::new(|_| {}),
        )
        .unwrap();
        let state = Arc::get_mut(&mut queue).unwrap();
        state.app_control = control.clone();
        state.updater = Arc::new(
            service::Service::new(db, engine.clone(), settings, Arc::new(|_| {})).unwrap(),
        );
        state.uninstall_engine = engine;
        state
            .extra_env
            .lock()
            .unwrap()
            .insert("FAKE_BREW_SCENARIO".into(), brew_scenario.into());
        state.extra_env.lock().unwrap().insert(
            "FAKE_BREW_CACHE".into(),
            root.join("brew-cache").to_string_lossy().into(),
        );
        state.native_runtime.lock().unwrap().download_client = Some(client);

        NativePrefetchFixture {
            _dir: dir,
            queue,
            app_id: app.id,
            unsigned_key,
            archive,
            control,
            app_path: installed,
            _server: server,
        }
    }

    #[tokio::test]
    async fn queued_native_update_prefetches_while_brew_installs_and_reuses_verified_cache() {
        let fx = native_prefetch_fixture("slow", "normal").await;
        let first = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::Cask,
                    token: "calibre".into(),
                }),
                TaskOptions {
                    greedy: true,
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        let second = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::App,
                    token: fx.app_id.clone(),
                }),
                TaskOptions {
                    source: Some(UpdateSource::Electron),
                    unsigned_update: Some(fx.unsigned_key.clone()),
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        // A native prefetch does not write Homebrew's shared cache, so Homebrew byte progress stays attributable.
        assert!(fx.queue.shared_cache_attributable());
        fx.queue.start();
        let overlapped = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let active = fx.queue.active().unwrap();
                let installing = active
                    .iter()
                    .any(|t| t.id == first.id && t.state == TaskState::Running)
                    && fx
                        .queue
                        .log(&first.id, None)
                        .unwrap()
                        .contains("FAKE_BREW_READY");
                let ready = active
                    .iter()
                    .any(|t| t.id == second.id && t.download == TaskDownload::Ready);
                if installing && ready {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(
            overlapped.is_ok(),
            "queued native app did not prefetch while Homebrew cask was installing"
        );
        let requests_path = PathBuf::from(format!("{}.requests", fx.archive.display()));
        let requests: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&requests_path).unwrap()).unwrap();
        assert_eq!(requests.len(), 1);

        // Cancel the Homebrew task so the native task runs next, reuses its verified cache,
        // and actually completes the bundle swap on disk.
        fx.queue.cancel(&first.id).unwrap();
        let first_ended = fx.queue.wait_terminal(&first.id).await.unwrap();
        assert_eq!(first_ended.state, TaskState::Canceled);
        let second_ended = fx.queue.wait_terminal(&second.id).await.unwrap();
        assert_eq!(
            second_ended.state,
            TaskState::Succeeded,
            "native update did not succeed after prefetch: {second_ended:?}"
        );
        let installed_info =
            plist::Value::from_file(fx.app_path.join("Contents/Info.plist")).unwrap();
        assert_eq!(
            installed_info
                .as_dictionary()
                .and_then(|d| d.get("CFBundleShortVersionString"))
                .and_then(|v| v.as_string()),
            Some("2.0.0"),
            "installed bundle on disk was not updated"
        );
        let requests_after: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&requests_path).unwrap()).unwrap();
        assert_eq!(
            requests_after.len(),
            1,
            "native install re-downloaded instead of reusing the verified prefetch cache"
        );
        fx.queue.shutdown();
    }

    #[tokio::test]
    async fn foreground_native_install_preempts_competing_same_archive_prefetch_without_e_busy() {
        // Mode `hold` stalls request #1 (the competing queued prefetch) mid-transfer while request #2
        // (the foreground install after preempting it) completes immediately.
        // Covers the real queue path where BOTH queued tasks already have registered prefetches and
        // the second task acquired the archive lock before the first transitioned to Running.
        let fx = native_prefetch_fixture("install_ok", "hold").await;
        let first = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::App,
                    token: fx.app_id.clone(),
                }),
                TaskOptions {
                    source: Some(UpdateSource::Electron),
                    unsigned_update: Some(fx.unsigned_key.clone()),
                    quit_running: false,
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        // Different options bypass task deduplication while targeting the exact same archive cache key.
        let second = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::App,
                    token: fx.app_id.clone(),
                }),
                TaskOptions {
                    source: Some(UpdateSource::Electron),
                    unsigned_update: Some(fx.unsigned_key.clone()),
                    quit_running: true,
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        assert_ne!(first.id, second.id);

        // Register BOTH prefetches in `queue.prefetches`, starting `second` first so `second` holds
        // the archive lock and `first`'s own prefetch blocks behind `second` inside `acquire_prefetch`.
        let second_entry = super::prefetch::Prefetch::new();
        let second_gate = second_entry.gate.clone().try_lock_owned().unwrap();
        let first_entry = super::prefetch::Prefetch::new();
        let first_gate = first_entry.gate.clone().try_lock_owned().unwrap();
        {
            let mut prefetches = fx.queue.prefetches.lock().unwrap();
            prefetches.insert(second.id.clone(), second_entry.clone());
            prefetches.insert(first.id.clone(), first_entry.clone());
        }
        let second_handle = {
            let queue = fx.queue.clone();
            let task = second.clone();
            let entry = second_entry.clone();
            tokio::spawn(async move {
                let res = queue.prefetch_native_app(&task, entry.cancel.clone()).await;
                drop(second_gate);
                res
            })
        };
        let requests_path = PathBuf::from(format!("{}.requests", fx.archive.display()));
        tokio::time::timeout(Duration::from_secs(10), async {
            while !requests_path.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("competing prefetch never locked archive");

        let first_prefetch_handle = {
            let queue = fx.queue.clone();
            let task = first.clone();
            let entry = first_entry.clone();
            tokio::spawn(async move {
                let res = queue.prefetch_native_app(&task, entry.cancel.clone()).await;
                drop(first_gate);
                res
            })
        };
        // Give `first`'s prefetch time to enter `acquire_prefetch` and queue behind `second`.
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(!first_prefetch_handle.is_finished());

        // Start the real queue loop: `first` transitions to Running, must register foreground priority
        // before awaiting its own prefetch, preempt `second`, abort its own waiting prefetch, and succeed.
        fx.queue.start();
        let first_ended =
            tokio::time::timeout(Duration::from_secs(10), fx.queue.wait_terminal(&first.id))
                .await
                .expect("foreground task stalled behind competing prefetch")
                .unwrap();
        assert_eq!(
            first_ended.state,
            TaskState::Succeeded,
            "foreground install failed: {first_ended:?}"
        );
        assert!(second_entry.cancel.load(Ordering::Acquire));

        let second_prefetch_err = tokio::time::timeout(Duration::from_secs(5), second_handle)
            .await
            .expect("preempted competing prefetch hung")
            .unwrap()
            .expect_err("preempted competing prefetch should be canceled");
        assert_eq!(second_prefetch_err.code, "E_INTERRUPTED");
        let first_prefetch_err =
            tokio::time::timeout(Duration::from_secs(5), first_prefetch_handle)
                .await
                .expect("waiting own prefetch hung")
                .unwrap()
                .expect_err("waiting own prefetch should be aborted in favor of foreground");
        assert_eq!(first_prefetch_err.code, "E_INTERRUPTED");

        let installed_info =
            plist::Value::from_file(fx.app_path.join("Contents/Info.plist")).unwrap();
        assert_eq!(
            installed_info
                .as_dictionary()
                .and_then(|d| d.get("CFBundleShortVersionString"))
                .and_then(|v| v.as_string()),
            Some("2.0.0")
        );
        let _ = fx.queue.cancel(&second.id);
        let _ = fx.queue.wait_terminal(&second.id).await;
        fx.queue.shutdown();
    }

    #[tokio::test]
    async fn native_prefetch_respects_extract_concurrency_limit() {
        let fx = native_prefetch_fixture("install_ok", "normal").await;
        // Saturate the background verify/extract concurrency semaphore before prefetch starts.
        let held_permits = fx
            .queue
            .native_extract_limit
            .clone()
            .acquire_many_owned(NATIVE_PREFETCH_EXTRACT_LIMIT as u32)
            .await
            .unwrap();
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "prefetch-limited",
            "op": "upgrade",
            "target": { "kind": "app", "token": fx.app_id },
            "options": {
                "source": "electron",
                "unsignedUpdate": fx.unsigned_key
            },
            "trigger": "manual",
            "state": "queued",
            "createdAt": 0
        }))
        .unwrap();
        let handle = {
            let queue = fx.queue.clone();
            tokio::spawn(async move {
                queue
                    .prefetch_native_app(&task, Arc::new(AtomicBool::new(false)))
                    .await
            })
        };
        let requests_path = PathBuf::from(format!("{}.requests", fx.archive.display()));
        // Network download runs immediately without waiting for an extract slot.
        tokio::time::timeout(Duration::from_secs(10), async {
            while !requests_path.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("network download did not start");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !handle.is_finished(),
            "prefetch entered verification/extraction while extract concurrency limit was saturated"
        );
        // The private stage copy (`<uuid>/archive`) must not be created until an extract permit is acquired.
        let staging_root = fx
            .queue
            .uninstall_engine
            .admin_root()
            .with_file_name(NATIVE_STAGING);
        let stage_archives: Vec<_> = std::fs::read_dir(&staging_root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name() != "downloads" && e.path().join("archive").exists())
            .collect();
        assert!(
            stage_archives.is_empty(),
            "stage archive copy was created before acquiring extract permit"
        );
        drop(held_permits);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("prefetch did not complete after extract permit was released")
            .unwrap()
            .expect("prefetch should succeed once extract permit is available");
        fx.queue.shutdown();
    }

    #[tokio::test]
    async fn native_prefetch_reserves_disk_budget_before_downloading() {
        let fx = native_prefetch_fixture("install_ok", "normal").await;
        let archive_bytes = std::fs::metadata(&fx.archive).unwrap().len();
        // Set a tight budget that fits one cache+stage download (`2 * archive_bytes`) but NOT two.
        let budget = Arc::new(NativeDiskBudget::new(archive_bytes * 3));
        // Simulate an already-active prefetch occupying `2 * archive_bytes` (only `1 * archive_bytes` left).
        let existing_cancel = Arc::new(AtomicBool::new(false));
        let existing_lease = budget
            .acquire_prefetch("other-archive-key", archive_bytes * 2, &existing_cancel)
            .await
            .unwrap();
        let mut queue = fx.queue;
        Arc::get_mut(&mut queue).unwrap().native_budget = budget.clone();

        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "prefetch-budget",
            "op": "upgrade",
            "target": { "kind": "app", "token": fx.app_id },
            "options": {
                "source": "electron",
                "unsignedUpdate": fx.unsigned_key
            },
            "trigger": "manual",
            "state": "queued",
            "createdAt": 0
        }))
        .unwrap();
        let handle = {
            let queue = queue.clone();
            tokio::spawn(async move {
                queue
                    .prefetch_native_app(&task, Arc::new(AtomicBool::new(false)))
                    .await
            })
        };
        let requests_path = PathBuf::from(format!("{}.requests", fx.archive.display()));
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !requests_path.exists(),
            "prefetch started downloading even though remaining disk budget was insufficient"
        );

        // Once the first prefetch finishes and drops its stage copy (shrinking from 2x to 1x),
        // `1x + 2x == 3x <= budget` so the second prefetch proceeds immediately.
        existing_lease.shrink(archive_bytes);
        tokio::time::timeout(Duration::from_secs(10), handle)
            .await
            .expect("prefetch did not resume after disk budget freed")
            .unwrap()
            .expect("prefetch should succeed once budget is available");
        assert!(requests_path.exists());
        drop(existing_lease);
        queue.shutdown();
    }

    #[tokio::test]
    async fn native_download_does_not_block_read_gate_or_queued_cask_prefetch() {
        let fx = native_prefetch_fixture("install_ok", "hold").await;
        let first = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::App,
                    token: fx.app_id.clone(),
                }),
                TaskOptions {
                    source: Some(UpdateSource::Electron),
                    unsigned_update: Some(fx.unsigned_key.clone()),
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        let second = fx
            .queue
            .enqueue(
                TaskOp::Upgrade,
                Some(TaskTarget {
                    kind: TaskKind::Cask,
                    token: "calibre".into(),
                }),
                TaskOptions {
                    greedy: true,
                    ..Default::default()
                },
                TaskTrigger::Manual,
            )
            .unwrap();
        fx.queue.start();
        let requests_path = PathBuf::from(format!("{}.requests", fx.archive.display()));
        // Wait until the native app task is actively mid-download (held by the TLS server).
        tokio::time::timeout(Duration::from_secs(10), async {
            while !requests_path.exists() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("native update never started downloading");

        // read_gate must not be write-locked during native download, and the queued cask must prefetch to Ready.
        assert!(
            fx.queue.read_gate.try_read().is_ok(),
            "native download held read_gate write lock"
        );
        let prefetched = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let active = fx.queue.active().unwrap();
                let first_running = active
                    .iter()
                    .any(|t| t.id == first.id && t.state == TaskState::Running);
                let second_ready = active
                    .iter()
                    .any(|t| t.id == second.id && t.download == TaskDownload::Ready);
                if first_running && second_ready {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(
            prefetched.is_ok(),
            "queued Homebrew cask was blocked from prefetching while native app downloaded"
        );
        std::fs::write(format!("{}.release", fx.archive.display()), "go").unwrap();
        fx.queue.cancel(&first.id).unwrap();
        fx.queue.cancel(&second.id).unwrap();
        let _ = fx.queue.wait_terminal(&first.id).await;
        let _ = fx.queue.wait_terminal(&second.id).await;
        fx.queue.shutdown();
    }

    #[tokio::test]
    async fn running_native_app_without_quit_consent_does_not_prefetch_or_touch_network() {
        let fx = native_prefetch_fixture("install_ok", "normal").await;
        fx.control
            .processes
            .lock()
            .unwrap()
            .push(crate::running_apps::Process {
                pid: 42,
                path: fx.app_path.clone(),
                bundle_id: "test.app".into(),
            });
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "prefetch-running",
            "op": "upgrade",
            "target": { "kind": "app", "token": fx.app_id },
            "options": {
                "source": "electron",
                "unsignedUpdate": fx.unsigned_key,
                "quitRunning": false
            },
            "trigger": "manual",
            "state": "queued",
            "createdAt": 0
        }))
        .unwrap();
        let error = fx
            .queue
            .prefetch_native_app(&task, Arc::new(AtomicBool::new(false)))
            .await
            .unwrap_err();
        assert_eq!(error.code, "E_APP_RUNNING");
        assert!(!PathBuf::from(format!("{}.requests", fx.archive.display())).exists());
        assert!(
            !fx.queue
                .uninstall_engine
                .admin_root()
                .with_file_name(NATIVE_STAGING)
                .exists()
        );
        fx.queue.shutdown();
    }
}
