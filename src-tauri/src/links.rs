use crate::picker_size::Dimensions;
use std::{
    collections::{HashMap, VecDeque},
    io,
    sync::Mutex,
};
use tauri::{PhysicalPosition, Url};

pub const MAIN_WINDOW: &str = "main";

#[derive(Debug, PartialEq, Eq)]
pub enum PickerClose {
    Finish(u64),
    Hide,
    Destroy,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PickerRecovery {
    ShowMain,
    UpdateWaiting(u64, usize),
    Ignore,
}

pub struct StartupLinks(Option<Vec<Url>>);

impl Default for StartupLinks {
    fn default() -> Self {
        Self(Some(Vec::new()))
    }
}

impl StartupLinks {
    pub fn route(&mut self, urls: Vec<Url>) -> Option<Vec<Url>> {
        if let Some(queued) = &mut self.0 {
            queued.extend(urls);
            None
        } else {
            Some(urls)
        }
    }

    pub fn ready(&mut self, initial: impl IntoIterator<Item = Url>) -> Vec<Url> {
        initial
            .into_iter()
            .chain(self.0.take().unwrap_or_default())
            .collect()
    }
}

#[derive(Default)]
pub struct PendingLinks {
    next_id: u64,
    by_window: HashMap<String, Link>,
    deferred: VecDeque<Link>,
    rendered_main_id: Option<u64>,
}

#[derive(Clone)]
pub struct Link {
    pub id: u64,
    pub url: Url,
    pub preferred_size: Option<Dimensions>,
    resize: ResizeTracking,
    fit_padding: Option<f64>,
    fit_position_pending: Option<PhysicalPosition<i32>>,
    fit_position_waiting_for_restore: bool,
    fit_growth_waiting_for_restore: bool,
    initial_fit_waiting_for_restore: bool,
    pub slot: usize,
    launch: LaunchState,
}

#[derive(Clone, Copy)]
enum ResizeTracking {
    NotShown,
    Loading(Dimensions),
    AwaitingNormalSize { was_presented: bool },
    Presented(Dimensions),
}

impl ResizeTracking {
    fn was_presented(self) -> bool {
        matches!(
            self,
            Self::Presented(_)
                | Self::AwaitingNormalSize {
                    was_presented: true
                }
        )
    }

    fn await_normal_size(&mut self) {
        *self = Self::AwaitingNormalSize {
            was_presented: self.was_presented(),
        };
    }

    fn restored_size(self, size: Dimensions) -> Self {
        if self.was_presented() {
            Self::Presented(size)
        } else {
            Self::Loading(size)
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LaunchState {
    Idle,
    Submitting { dismiss: bool },
    Submitted,
    Dismissing,
}

impl PendingLinks {
    pub fn add(
        &mut self,
        urls: impl IntoIterator<Item = Url>,
        preferred_size: Option<Dimensions>,
    ) -> Vec<String> {
        let mut windows = Vec::new();
        for url in urls.into_iter().filter(supported) {
            self.next_id += 1;
            let id = self.next_id;
            let slot = (0..)
                .find(|slot| self.by_window.values().all(|link| link.slot != *slot))
                .expect("a finite collection always has an unused slot");
            let window = if slot == 0 {
                MAIN_WINDOW.to_owned()
            } else {
                format!("picker-{id}")
            };
            self.by_window.insert(
                window.clone(),
                Link {
                    id,
                    url,
                    preferred_size,
                    resize: ResizeTracking::NotShown,
                    fit_padding: None,
                    fit_position_pending: None,
                    fit_position_waiting_for_restore: false,
                    fit_growth_waiting_for_restore: false,
                    initial_fit_waiting_for_restore: false,
                    slot,
                    launch: LaunchState::Idle,
                },
            );
            windows.push(window);
        }
        windows
    }

    pub fn get(&self, window: &str) -> Option<&Link> {
        self.by_window.get(window)
    }

    pub fn get_with_id(&self, window: &str, id: u64) -> Option<&Link> {
        self.get(window).filter(|link| link.id == id)
    }

    pub fn confirm_main_render(&mut self, id: u64) {
        if self.get_with_id(MAIN_WINDOW, id).is_some() {
            self.rendered_main_id = Some(id);
        }
    }

    pub fn close_request(&self, window: &str) -> PickerClose {
        match self.get(window) {
            Some(link) if window != MAIN_WINDOW || self.rendered_main_id == Some(link.id) => {
                PickerClose::Finish(link.id)
            }
            _ if window == MAIN_WINDOW => PickerClose::Hide,
            _ => PickerClose::Destroy,
        }
    }

    pub fn can_fit(&self, window: &str, id: Option<u64>, grow_only: bool) -> bool {
        match (self.get(window), id) {
            (Some(link), Some(id)) => {
                link.id == id
                    && if grow_only {
                        link.preferred_size.is_none()
                    } else {
                        link.initial_fit_waiting_for_restore
                            || link.fit_position_pending.is_some()
                            || !matches!(link.resize, ResizeTracking::Presented(_))
                    }
            }
            (None, None) => true,
            _ => false,
        }
    }

    pub fn fit_growth_mode(
        &self,
        window: &str,
        id: u64,
        grow_only: bool,
        grow_if_presented: bool,
    ) -> Option<bool> {
        let link = self.get_with_id(window, id)?;
        let grow = grow_only
            || (grow_if_presented
                && !link.initial_fit_waiting_for_restore
                && link.preferred_size.is_none()
                && link.resize.was_presented());
        self.can_fit(window, Some(id), grow).then_some(grow)
    }

    pub fn defer_fit_growth(
        &mut self,
        window: &str,
        id: u64,
        grow_only: bool,
        grow_if_presented: bool,
    ) {
        if let Some(link) = self.by_window.get_mut(window).filter(|link| {
            link.id == id && link.preferred_size.is_none() && (grow_only || grow_if_presented)
        }) {
            link.fit_growth_waiting_for_restore = true;
            link.resize.await_normal_size();
        }
    }

    pub fn fit_growth_is_deferred(&self, window: &str) -> bool {
        self.get(window)
            .is_some_and(|link| link.fit_growth_waiting_for_restore)
    }

    pub fn defer_initial_fit(&mut self, window: &str, id: u64) -> bool {
        let Some(link) = self.by_window.get_mut(window).filter(|link| {
            link.id == id && link.fit_position_pending.is_none() && !link.resize.was_presented()
        }) else {
            return false;
        };
        link.initial_fit_waiting_for_restore = true;
        true
    }

    pub fn initial_fit_is_deferred(&self, window: &str) -> bool {
        self.get(window)
            .is_some_and(|link| link.initial_fit_waiting_for_restore)
    }

    pub fn resume_initial_fit(&mut self, window: &str, size: Option<Dimensions>) -> bool {
        let Some(size) = size.filter(|size| size.is_valid()) else {
            return false;
        };
        let Some(link) = self
            .by_window
            .get_mut(window)
            .filter(|link| link.initial_fit_waiting_for_restore)
        else {
            return false;
        };
        link.initial_fit_waiting_for_restore = false;
        // The restored size is a baseline until the first layout fit succeeds.
        link.resize = ResizeTracking::Loading(size);
        true
    }

    pub fn take_deferred_fit_growth(
        &mut self,
        window: &str,
        restored_size: Option<Dimensions>,
    ) -> bool {
        let Some(link) = self.by_window.get_mut(window) else {
            return false;
        };
        if !std::mem::take(&mut link.fit_growth_waiting_for_restore) {
            return false;
        }
        if matches!(link.resize, ResizeTracking::AwaitingNormalSize { .. }) {
            if let Some(size) = restored_size.filter(|size| size.is_valid()) {
                link.resize = link.resize.restored_size(size);
            }
        }
        true
    }

    pub fn track_loading_size(&mut self, window: &str, id: u64, size: Dimensions) {
        if let Some(link) = self.by_window.get_mut(window).filter(|link| {
            link.id == id && matches!(link.resize, ResizeTracking::NotShown) && size.is_valid()
        }) {
            link.resize = ResizeTracking::Loading(size);
        }
    }

    pub fn record_scale_change(&mut self, window: &str, size: Dimensions, is_normal: bool) {
        if let Some(link) = self.by_window.get_mut(window).filter(|_| size.is_valid()) {
            if !is_normal && link.fit_position_pending.is_some() {
                link.fit_position_waiting_for_restore = true;
            }
            match &mut link.resize {
                ResizeTracking::Loading(last) | ResizeTracking::Presented(last) => {
                    if is_normal {
                        *last = size;
                    } else {
                        // The next normal resize is the restored frame, not a user resize.
                        link.resize.await_normal_size();
                    }
                }
                _ => {}
            }
        }
    }

    pub fn fit_needs_position(&self, window: &str, id: Option<u64>, size_changed: bool) -> bool {
        size_changed
            || id
                .and_then(|id| self.get_with_id(window, id))
                .is_some_and(|link| link.fit_position_pending.is_some())
    }

    pub fn record_move(
        &mut self,
        window: &str,
        position: PhysicalPosition<i32>,
        is_normal: bool,
        focused: bool,
        normal_size: Option<Dimensions>,
    ) -> bool {
        let Some(link) = self.by_window.get_mut(window) else {
            return false;
        };
        let Some(pending) = link.fit_position_pending else {
            return false;
        };
        if !is_normal {
            link.fit_position_waiting_for_restore = true;
            link.resize.await_normal_size();
            return false;
        }
        let restored = std::mem::take(&mut link.fit_position_waiting_for_restore);
        if restored && matches!(link.resize, ResizeTracking::AwaitingNormalSize { .. }) {
            // A restore that only moves the window may never send Resized.
            if let Some(size) = normal_size.filter(|size| size.is_valid()) {
                link.resize = ResizeTracking::Presented(size);
            }
        }
        if pending != position {
            link.fit_position_pending = None;
            return false;
        }
        restored || focused
    }

    pub fn set_presented(&mut self, window: &str, id: u64, size: Dimensions) {
        if let Some(link) = self.by_window.get_mut(window).filter(|link| link.id == id) {
            link.resize = ResizeTracking::Presented(size);
            link.fit_position_pending = None;
            link.fit_position_waiting_for_restore = false;
            link.initial_fit_waiting_for_restore = false;
        }
    }

    pub fn record_fit_failure(
        &mut self,
        window: &str,
        id: u64,
        target: Dimensions,
        actual: Dimensions,
        grow_only: bool,
        position_pending: Option<PhysicalPosition<i32>>,
    ) {
        if let Some(link) = self.by_window.get_mut(window).filter(|link| {
            link.id == id
                && matches!(link.resize, ResizeTracking::Presented(size) if !size.differs_from(target))
        }) {
            link.fit_position_pending = position_pending;
            link.resize = if grow_only {
                ResizeTracking::Presented(actual)
            } else {
                ResizeTracking::Loading(actual)
            };
        }
    }

    pub fn fit_padding(&mut self, window: &str, id: u64, measured: Option<f64>) -> f64 {
        let Some(link) = self.by_window.get_mut(window).filter(|link| link.id == id) else {
            return 0.0;
        };
        // Later layout messages can still describe the viewport before a resize.
        link.fit_padding = link.fit_padding.or(measured);
        link.fit_padding.unwrap_or_default()
    }

    pub fn track_restored_size(&mut self, window: &str, id: u64) {
        if let Some(link) = self.by_window.get_mut(window).filter(|link| {
            link.id == id
                && (link.fit_position_pending.is_some()
                    || !matches!(link.resize, ResizeTracking::Presented(_)))
        }) {
            link.resize.await_normal_size();
            link.fit_position_waiting_for_restore = link.fit_position_pending.is_some();
        }
    }

    pub fn record_resize(&mut self, window: &str, size: Dimensions) -> bool {
        let Some(link) = self.by_window.get_mut(window).filter(|_| size.is_valid()) else {
            return false;
        };
        match link.resize {
            ResizeTracking::NotShown => false,
            ResizeTracking::AwaitingNormalSize { .. } => {
                link.resize = link.resize.restored_size(size);
                false
            }
            ResizeTracking::Loading(last) | ResizeTracking::Presented(last) => {
                if !size.differs_from(last) {
                    return false;
                }
                link.resize = ResizeTracking::Presented(size);
                link.fit_position_pending = None;
                link.fit_position_waiting_for_restore = false;
                link.preferred_size = Some(size);
                true
            }
        }
    }

    pub fn finish(&mut self, window: &str, id: u64) -> Option<Link> {
        let link = self
            .by_window
            .get_mut(window)
            .filter(|link| link.id == id)?;
        if let LaunchState::Submitting { dismiss } = &mut link.launch {
            *dismiss = true;
            return None;
        }
        self.by_window.remove(window)
    }

    pub fn remove(&mut self, window: &str) -> Option<Link> {
        self.by_window.remove(window)
    }

    pub fn recover_window(
        &mut self,
        window: &str,
        preferred_size: Option<Dimensions>,
        main_hidden: bool,
    ) -> PickerRecovery {
        let promoted = self.defer(window, preferred_size);
        match self.get(MAIN_WINDOW) {
            Some(_) if promoted || (main_hidden && self.deferred_count() > 0) => {
                PickerRecovery::ShowMain
            }
            Some(link) => PickerRecovery::UpdateWaiting(link.id, self.deferred_count()),
            None => PickerRecovery::Ignore,
        }
    }

    pub fn defer(&mut self, window: &str, preferred_size: Option<Dimensions>) -> bool {
        let Some(link) = self.remove(window) else {
            return false;
        };
        self.deferred.push_back(link);
        self.show_next_deferred(preferred_size)
    }

    pub fn show_next_deferred(&mut self, preferred_size: Option<Dimensions>) -> bool {
        if self.by_window.contains_key(MAIN_WINDOW) {
            return false;
        }
        let Some(mut link) = self.deferred.pop_front() else {
            return false;
        };
        link.slot = 0;
        link.preferred_size = preferred_size;
        link.resize = ResizeTracking::NotShown;
        link.fit_padding = None;
        link.fit_position_pending = None;
        link.fit_position_waiting_for_restore = false;
        link.fit_growth_waiting_for_restore = false;
        link.initial_fit_waiting_for_restore = false;
        self.by_window.insert(MAIN_WINDOW.to_owned(), link);
        true
    }

    pub fn deferred_count(&self) -> usize {
        self.deferred.len()
    }

    pub fn windows(&self) -> impl Iterator<Item = (&String, &Link)> {
        self.by_window.iter()
    }
}

#[derive(Debug)]
pub enum LaunchError {
    DismissedOrAlreadySubmitted,
    Platform(io::Error),
}

impl From<io::Error> for LaunchError {
    fn from(error: io::Error) -> Self {
        Self::Platform(error)
    }
}

pub struct LaunchRequest<'a> {
    pending: &'a Mutex<PendingLinks>,
    window: &'a str,
    id: u64,
    submitted: bool,
    dismiss: &'a dyn Fn(),
}

impl<'a> LaunchRequest<'a> {
    pub fn new(
        pending: &'a Mutex<PendingLinks>,
        window: &'a str,
        id: u64,
        dismiss: &'a dyn Fn(),
    ) -> Self {
        Self {
            pending,
            window,
            id,
            submitted: false,
            dismiss,
        }
    }

    pub fn submit<T>(&mut self, submit: impl FnOnce() -> io::Result<T>) -> Result<T, LaunchError> {
        {
            let mut pending = self.pending.lock().unwrap();
            let Some(link) = pending
                .by_window
                .get_mut(self.window)
                .filter(|link| link.id == self.id && link.launch == LaunchState::Idle)
            else {
                return Err(LaunchError::DismissedOrAlreadySubmitted);
            };
            // Defer dismissal only for this picker until the synchronous handoff returns.
            link.launch = LaunchState::Submitting { dismiss: false };
            self.submitted = true;
        }

        let result = submit().map_err(LaunchError::from);
        let next = if result.is_ok() {
            LaunchState::Submitted
        } else {
            LaunchState::Idle
        };
        let dismiss = self.set_launch_state(next);
        self.submitted = result.is_ok() && !dismiss;
        if dismiss {
            (self.dismiss)();
        }
        result
    }

    fn set_launch_state(&self, next: LaunchState) -> bool {
        let mut pending = self.pending.lock().unwrap();
        let Some(link) = pending
            .by_window
            .get_mut(self.window)
            .filter(|link| link.id == self.id)
        else {
            return false;
        };
        let dismiss = link.launch == (LaunchState::Submitting { dismiss: true });
        link.launch = if dismiss {
            LaunchState::Dismissing
        } else {
            next
        };
        dismiss
    }

    pub fn complete(mut self) {
        self.submitted = false;
    }
}

impl Drop for LaunchRequest<'_> {
    fn drop(&mut self) {
        if self.submitted && self.set_launch_state(LaunchState::Idle) {
            (self.dismiss)();
        }
    }
}

fn supported(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => url.has_host(),
        #[cfg(target_os = "macos")]
        "file" => url.to_file_path().ok().is_some_and(|path| {
            path.extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| {
                    ["htm", "html", "shtm", "shtml", "xht", "xhtm", "xhtml"]
                        .iter()
                        .any(|supported| extension.eq_ignore_ascii_case(supported))
                })
        }),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn dismissal_during_preparation_prevents_submission() {
        let address = url("https://example.com/");
        let pending = Mutex::new(PendingLinks::default());
        pending.lock().unwrap().add([address.clone()], None);
        let mut launch = LaunchRequest::new(&pending, MAIN_WINDOW, 1, &|| {});

        pending.lock().unwrap().finish(MAIN_WINDOW, 1).unwrap();
        pending.lock().unwrap().add([address], None);
        assert!(matches!(
            launch
                .submit(|| -> io::Result<()> { panic!("the dismissed URL must not be submitted") }),
            Err(LaunchError::DismissedOrAlreadySubmitted)
        ));
        assert_eq!(pending.lock().unwrap().get(MAIN_WINDOW).unwrap().id, 2);
    }

    #[test]
    fn dismissing_during_handoff_waits_only_for_that_picker() {
        let address = url("https://example.com/");
        let pending = Mutex::new(PendingLinks::default());
        pending
            .lock()
            .unwrap()
            .add([address.clone(), address], None);
        let dismissed = std::cell::Cell::new(false);
        let dismiss = || {
            assert!(pending.lock().unwrap().finish(MAIN_WINDOW, 1).is_some());
            dismissed.set(true);
        };
        let mut request = LaunchRequest::new(&pending, MAIN_WINDOW, 1, &dismiss);
        request
            .submit(|| {
                let mut links = pending.try_lock().unwrap();
                assert!(links.finish(MAIN_WINDOW, 1).is_none());
                assert!(links.finish(MAIN_WINDOW, 1).is_none());
                assert!(links.get(MAIN_WINDOW).is_some());
                assert!(links.finish("picker-2", 2).is_some());
                assert!(!dismissed.get());
                Ok(())
            })
            .unwrap();
        assert!(dismissed.get());
        assert!(pending.lock().unwrap().get(MAIN_WINDOW).is_none());
    }

    #[test]
    fn failed_handoff_cannot_retry_while_dismissal_is_queued() {
        let pending = Mutex::new(PendingLinks::default());
        pending
            .lock()
            .unwrap()
            .add([url("https://example.com/")], None);
        let dismissals = std::cell::Cell::new(0);
        let dismiss = || dismissals.set(dismissals.get() + 1);
        let mut request = LaunchRequest::new(&pending, MAIN_WINDOW, 1, &dismiss);
        assert!(matches!(
            request.submit::<()>(|| {
                assert!(pending.lock().unwrap().finish(MAIN_WINDOW, 1).is_none());
                Err(io::Error::other("dispatch failed"))
            }),
            Err(LaunchError::Platform(_))
        ));
        drop(request);
        assert_eq!(dismissals.get(), 1);
        assert!(matches!(
            LaunchRequest::new(&pending, MAIN_WINDOW, 1, &dismiss).submit(|| Ok(())),
            Err(LaunchError::DismissedOrAlreadySubmitted)
        ));
        assert!(pending.lock().unwrap().finish(MAIN_WINDOW, 1).is_some());
    }

    #[test]
    fn os_submission_and_response_leave_other_pickers_available() {
        let address = url("https://example.com/");
        let pending = Mutex::new(PendingLinks::default());
        pending
            .lock()
            .unwrap()
            .add([address.clone(), address.clone()], None);
        let mut first = LaunchRequest::new(&pending, MAIN_WINDOW, 1, &|| {});
        first
            .submit(|| {
                let mut links = pending
                    .try_lock()
                    .expect("OS handoff must not lock the queue");
                assert!(links.finish("picker-2", 2).is_some());
                assert_eq!(links.add([address.clone()], None), ["picker-3"]);
                Ok(())
            })
            .unwrap();
        assert!(matches!(
            LaunchRequest::new(&pending, MAIN_WINDOW, 1, &|| {}).submit(|| Ok(())),
            Err(LaunchError::DismissedOrAlreadySubmitted)
        ));

        pending.try_lock().unwrap().finish(MAIN_WINDOW, 1).unwrap();
        pending.lock().unwrap().add([address], None);
        let mut second = LaunchRequest::new(&pending, MAIN_WINDOW, 4, &|| {});
        second.submit(|| Ok(())).unwrap();
        drop(first);
        assert!(matches!(
            LaunchRequest::new(&pending, MAIN_WINDOW, 4, &|| {}).submit(|| Ok(())),
            Err(LaunchError::DismissedOrAlreadySubmitted)
        ));

        drop(second);
        let mut retry = LaunchRequest::new(&pending, MAIN_WINDOW, 4, &|| {});
        assert!(retry
            .submit::<()>(|| Err(io::Error::other("failed submission")))
            .is_err());
        drop(retry);
        let mut retry = LaunchRequest::new(&pending, MAIN_WINDOW, 4, &|| {});
        retry.submit(|| Ok(())).unwrap();
        retry.complete();
        assert!(matches!(
            LaunchRequest::new(&pending, MAIN_WINDOW, 4, &|| {}).submit(|| Ok(())),
            Err(LaunchError::DismissedOrAlreadySubmitted)
        ));
    }

    #[test]
    fn delivers_all_cold_start_documents_only_after_setup() {
        let mut startup = StartupLinks::default();
        let first = url("file:///tmp/first.html");
        let second = url("file:///tmp/second.html");
        let third = url("https://example.com/next");
        assert_eq!(startup.route(vec![first.clone()]), None);
        assert_eq!(startup.route(vec![second.clone()]), None);
        assert_eq!(startup.ready([]), vec![first, second]);
        assert!(startup.ready([]).is_empty());
        assert_eq!(startup.route(vec![third.clone()]), Some(vec![third]));
    }

    #[test]
    fn opens_initial_windows_arguments_before_links_forwarded_during_startup() {
        let mut startup = StartupLinks::default();
        let mut pending = PendingLinks::default();

        for address in ["https://example.com/forwarded", "http://example.com/next"] {
            let urls = startup.route(vec![url(address)]);
            assert!(urls.is_none());
        }
        assert!(pending.get(MAIN_WINDOW).is_none());

        let ready = startup.ready([url("https://example.com/initial")]);
        let windows = pending.add(ready, None);
        assert_eq!(windows, ["main", "picker-2", "picker-3"]);
        let paths: Vec<_> = windows
            .iter()
            .map(|window| pending.get(window).unwrap().url.path())
            .collect();
        assert_eq!(paths, ["/initial", "/forwarded", "/next"]);
        assert!(startup.ready([]).is_empty());

        let running = startup
            .route(vec![url("https://example.com/running")])
            .unwrap();
        assert_eq!(pending.add(running, None), ["picker-4"]);
    }

    #[test]
    fn links_get_independent_windows_and_can_finish_out_of_order() {
        let mut links = PendingLinks::default();
        assert!(links
            .add(
                [url("file:///tmp/local.txt"), url("mailto:test@example.com")],
                None
            )
            .is_empty());
        let windows = links.add(
            [
                url("https://example.com/first"),
                url("http://example.com/second"),
            ],
            None,
        );
        assert_eq!(windows, ["main", "picker-2"]);
        assert_eq!(links.get(MAIN_WINDOW).unwrap().url.path(), "/first");
        assert_eq!(links.get("picker-2").unwrap().url.path(), "/second");
        assert!(links.finish(MAIN_WINDOW, 2).is_none());
        assert!(links.finish("picker-2", 2).is_some());
        assert!(links.get(MAIN_WINDOW).is_some());
        assert!(links.get("picker-2").is_none());
    }

    #[test]
    fn repeated_urls_stay_independent_and_reusing_main_rejects_old_actions() {
        let mut links = PendingLinks::default();
        let link = url("https://example.com/");
        links.add([link.clone(), link.clone()], None);
        assert!(links.finish(MAIN_WINDOW, 1).is_some());
        assert_eq!(links.add([link.clone()], None), [MAIN_WINDOW]);
        assert!(links.finish(MAIN_WINDOW, 1).is_none());
        assert_eq!(links.get_with_id(MAIN_WINDOW, 3).unwrap().url, link);
        assert_eq!(links.get_with_id("picker-2", 2).unwrap().url, link);
    }

    #[test]
    fn later_fit_requests_reuse_the_original_viewport_padding() {
        let mut links = PendingLinks::default();
        links.add([url("https://example.com/first")], None);
        assert_eq!(links.fit_padding(MAIN_WINDOW, 1, Some(32.0)), 32.0);
        assert_eq!(links.fit_padding(MAIN_WINDOW, 1, Some(55.0)), 32.0);
        links.finish(MAIN_WINDOW, 1).unwrap();
        links.add([url("https://example.com/next")], None);
        assert_eq!(links.fit_padding(MAIN_WINDOW, 2, Some(25.0)), 25.0);
    }

    #[test]
    fn tracks_manual_resize_after_a_link_is_first_shown_maximized() {
        let mut links = PendingLinks::default();
        let restored = Dimensions {
            width: 460.0,
            height: 465.0,
        };
        let manual = Dimensions {
            width: 530.0,
            height: 575.0,
        };
        links.add([url("https://example.com/first")], None);
        links.track_restored_size(MAIN_WINDOW, 1);
        assert!(!links.record_resize(MAIN_WINDOW, restored));
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(links.record_resize(MAIN_WINDOW, manual));
        assert!(!links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(!links.record_resize(MAIN_WINDOW, manual));
    }

    #[test]
    fn keeps_the_users_resize_while_the_first_browser_list_is_loading() {
        let mut links = PendingLinks::default();
        let start = Dimensions {
            width: 460.0,
            height: 465.0,
        };
        let chosen = Dimensions {
            width: 530.0,
            height: 575.0,
        };
        links.add([url("https://example.com/first")], None);
        assert!(!links.record_resize(MAIN_WINDOW, start));
        links.track_loading_size(MAIN_WINDOW, 1, start);
        assert!(!links.record_resize(MAIN_WINDOW, start));
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));

        assert!(links.record_resize(MAIN_WINDOW, chosen));
        assert!(!links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(!links.record_resize(MAIN_WINDOW, chosen));
        assert!(!links.can_fit(MAIN_WINDOW, None, false));
        links.finish(MAIN_WINDOW, 1).unwrap();
        assert!(links.can_fit(MAIN_WINDOW, None, false));
    }

    #[test]
    fn resuming_normal_size_after_a_maximized_scale_change_does_not_create_a_preference() {
        let mut links = PendingLinks::default();
        let normal = Dimensions {
            width: 460.0,
            height: 695.0,
        };
        let maximized = Dimensions {
            width: 1280.0,
            height: 840.0,
        };
        let restored = Dimensions {
            width: 455.0,
            height: 690.0,
        };
        links.add([url("https://example.com/first")], None);
        links.set_presented(MAIN_WINDOW, 1, normal);
        links.record_scale_change(MAIN_WINDOW, maximized, false);
        assert!(!links.record_resize(MAIN_WINDOW, restored));
        assert!(links.record_resize(MAIN_WINDOW, normal));
    }

    #[test]
    fn only_new_pickers_inherit_the_most_recent_manual_size() {
        let mut links = PendingLinks::default();
        let automatic = Dimensions {
            width: 460.0,
            height: 695.0,
        };
        let custom = Dimensions {
            width: 530.0,
            height: 575.0,
        };
        let address = url("https://example.com/");
        links.add([address.clone(), address.clone()], None);
        links.set_presented(MAIN_WINDOW, 1, automatic);
        links.set_presented("picker-2", 2, automatic);
        assert!(links.record_resize("picker-2", custom));
        assert!(links.can_fit(MAIN_WINDOW, Some(1), true));
        assert!(!links.can_fit("picker-2", Some(2), true));
        links.add([address], Some(custom));
        assert_eq!(links.get("picker-3").unwrap().preferred_size, Some(custom));
        assert!(!links.can_fit("picker-3", Some(3), true));
    }

    #[test]
    fn a_monitor_size_change_while_loading_does_not_replace_the_preference() {
        let mut links = PendingLinks::default();
        let start = Dimensions {
            width: 460.0,
            height: 465.0,
        };
        let display_size = Dimensions {
            width: 455.0,
            height: 460.0,
        };
        links.add([url("https://example.com/first")], None);
        links.track_loading_size(MAIN_WINDOW, 1, start);
        links.record_scale_change(MAIN_WINDOW, display_size, true);
        assert!(!links.record_resize(MAIN_WINDOW, display_size));
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));
    }

    #[test]
    fn records_resizes_in_event_order_before_either_window_closes() {
        let mut links = PendingLinks::default();
        let mut size = crate::picker_size::PickerSize::default();
        let default = Dimensions {
            width: 460.0,
            height: 465.0,
        };
        let first = Dimensions {
            width: 530.0,
            height: 550.0,
        };
        let second = Dimensions {
            width: 580.0,
            height: 600.0,
        };
        links.add([url("https://example.com/first")], None);
        assert!(!links.record_resize(MAIN_WINDOW, default));
        links.set_presented(MAIN_WINDOW, 1, default);
        assert!(!links.record_resize(MAIN_WINDOW, default));
        assert!(links.record_resize(MAIN_WINDOW, first));
        size.remember(first);

        links.add([url("https://example.com/second")], None);
        links.set_presented("picker-2", 2, size.preferred.unwrap());
        assert!(!links.record_resize("picker-2", first));
        assert!(links.record_resize("picker-2", second));
        size.remember(second);
        links.finish("picker-2", 2).unwrap();
        links.finish(MAIN_WINDOW, 1).unwrap();
        assert_eq!(size.preferred, Some(second));
    }

    #[test]
    fn failed_windows_keep_their_original_links_in_the_main_picker_queue() {
        let mut links = PendingLinks::default();
        let first = url("https://example.com/first");
        let second = url("https://example.com/second?q=a%20b");
        let third = url("https://example.com/third");
        links.add([first, second.clone(), third.clone()], None);
        assert!(!links.defer("picker-2", None));
        assert!(!links.defer("picker-3", None));
        assert!(!links.defer("picker-3", None));
        assert_eq!(links.deferred_count(), 2);
        links.finish(MAIN_WINDOW, 1).unwrap();
        assert!(links.show_next_deferred(None));
        assert_eq!(links.get_with_id(MAIN_WINDOW, 2).unwrap().url, second);
        links.finish(MAIN_WINDOW, 2).unwrap();
        assert!(links.show_next_deferred(None));
        assert_eq!(links.get_with_id(MAIN_WINDOW, 3).unwrap().url, third);
        assert_eq!(links.deferred_count(), 0);
    }

    #[test]
    fn a_same_size_fit_keeps_position_except_when_completing_a_previous_resize() {
        let mut links = PendingLinks::default();
        let address = url("https://example.com/");
        links.add([address.clone()], None);
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };

        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(1), false));
        assert!(links.fit_needs_position(MAIN_WINDOW, Some(1), true));
        assert!(!links.fit_needs_position(MAIN_WINDOW, None, false));

        links.set_presented(MAIN_WINDOW, 1, size);
        links.record_fit_failure(
            MAIN_WINDOW,
            1,
            size,
            size,
            false,
            Some(PhysicalPosition::new(0, 0)),
        );
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(links.fit_needs_position(MAIN_WINDOW, Some(1), false));

        links.set_presented(MAIN_WINDOW, 1, size);
        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(1), false));

        links.record_fit_failure(
            MAIN_WINDOW,
            1,
            size,
            size,
            true,
            Some(PhysicalPosition::new(0, 0)),
        );
        links.finish(MAIN_WINDOW, 1).unwrap();
        links.add([address], None);
        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(2), false));
    }

    #[test]
    fn moving_the_picker_cancels_only_the_pending_position_retry() {
        let mut links = PendingLinks::default();
        let address = url("https://example.com/");
        links.add([address.clone(), address], None);
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        let position = PhysicalPosition::new(100, 200);
        for (window, id) in [(MAIN_WINDOW, 1), ("picker-2", 2)] {
            links.set_presented(window, id, size);
            links.record_fit_failure(window, id, size, size, true, Some(position));
        }

        // A delayed move notification for the position already observed after failure is harmless.
        links.record_move(MAIN_WINDOW, position, true, false, None);
        assert!(links.fit_needs_position(MAIN_WINDOW, Some(1), false));

        links.record_move(
            MAIN_WINDOW,
            PhysicalPosition::new(130, 200),
            true,
            false,
            None,
        );
        links.record_move(MAIN_WINDOW, position, true, false, None);
        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(1), false));
        assert!(links.fit_needs_position(MAIN_WINDOW, Some(1), true));
        assert!(links.fit_needs_position("picker-2", Some(2), false));
    }

    #[test]
    fn a_pending_position_retry_uses_the_restored_window_position() {
        let mut links = PendingLinks::default();
        links.add([url("https://example.com/")], None);
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        let position = PhysicalPosition::new(100, 200);
        links.set_presented(MAIN_WINDOW, 1, size);
        links.record_fit_failure(MAIN_WINDOW, 1, size, size, false, Some(position));

        // Non-normal coordinates must not replace the normal position before restoration.
        links.record_move(MAIN_WINDOW, PhysicalPosition::new(0, 0), false, false, None);
        links.track_restored_size(MAIN_WINDOW, 1);
        links.record_scale_change(MAIN_WINDOW, size, false);
        let restored_size = Dimensions {
            width: 465.0,
            ..size
        };
        assert!(!links.record_resize(MAIN_WINDOW, restored_size));
        assert!(links.record_move(MAIN_WINDOW, position, true, false, None));
        assert!(!links.record_move(MAIN_WINDOW, position, true, false, None));
        assert!(links.record_move(MAIN_WINDOW, position, true, true, None));
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(links.fit_needs_position(MAIN_WINDOW, Some(1), false));

        assert!(!links.record_move(MAIN_WINDOW, PhysicalPosition::new(0, 0), false, false, None));
        assert!(!links.record_move(
            MAIN_WINDOW,
            PhysicalPosition::new(130, 200),
            true,
            false,
            None
        ));
        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(1), false));
    }

    #[test]
    fn saves_the_first_manual_resize_after_restoring_only_the_position() {
        let mut links = PendingLinks::default();
        links.add([url("https://example.com/")], None);
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        let position = PhysicalPosition::new(100, 200);
        links.set_presented(MAIN_WINDOW, 1, size);
        links.record_fit_failure(MAIN_WINDOW, 1, size, size, false, Some(position));

        assert!(!links.record_move(MAIN_WINDOW, position, false, false, None));
        assert!(!links.record_move(
            MAIN_WINDOW,
            PhysicalPosition::new(90, 440),
            true,
            true,
            Some(size),
        ));
        assert!(!links.fit_needs_position(MAIN_WINDOW, Some(1), false));
        assert!(links.get(MAIN_WINDOW).unwrap().preferred_size.is_none());

        let manual = Dimensions {
            width: 500.0,
            height: 600.0,
        };
        assert!(links.record_resize(MAIN_WINDOW, manual));
        assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, Some(manual));
    }

    #[test]
    fn additional_choices_can_grow_an_automatic_picker_after_initial_fit() {
        let mut links = PendingLinks::default();
        let url = url("https://example.com/");
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        links.add([url.clone(), url], None);
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
            Some(false)
        );
        links.set_presented(MAIN_WINDOW, 1, size);
        assert_eq!(links.fit_growth_mode(MAIN_WINDOW, 1, false, false), None);
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
            Some(true)
        );
        assert_eq!(links.fit_growth_mode(MAIN_WINDOW, 2, false, true), None);

        assert!(links.record_resize(
            MAIN_WINDOW,
            Dimensions {
                height: 630.0,
                ..size
            }
        ));
        assert_eq!(links.fit_growth_mode(MAIN_WINDOW, 1, false, true), None);
        assert_eq!(
            links.fit_growth_mode("picker-2", 2, false, true),
            Some(false)
        );
    }

    #[test]
    fn a_new_picker_in_a_maximized_window_still_gets_its_initial_fit_after_restore() {
        let mut links = PendingLinks::default();
        let url = url("https://example.com/");
        let old_size = Dimensions {
            width: 460.0,
            height: 640.0,
        };
        links.add([url.clone()], None);
        links.set_presented(MAIN_WINDOW, 1, old_size);
        links.finish(MAIN_WINDOW, 1).unwrap();
        links.add([url], None);

        links.track_restored_size(MAIN_WINDOW, 2);
        assert!(links.defer_initial_fit(MAIN_WINDOW, 2));
        assert!(links.initial_fit_is_deferred(MAIN_WINDOW));
        assert!(links.resume_initial_fit(MAIN_WINDOW, Some(old_size)));
        assert!(!links.record_resize(MAIN_WINDOW, old_size));
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 2, false, false),
            Some(false)
        );
        assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, None);

        let fitted = Dimensions {
            height: 465.0,
            ..old_size
        };
        links.set_presented(MAIN_WINDOW, 2, fitted);
        assert!(!links.initial_fit_is_deferred(MAIN_WINDOW));
        assert!(!links.record_resize(MAIN_WINDOW, fitted));
    }

    #[test]
    fn a_restore_before_the_first_fit_request_keeps_the_new_link_eligible_for_fitting() {
        let mut links = PendingLinks::default();
        let url = url("https://example.com/");
        let old_size = Dimensions {
            width: 460.0,
            height: 640.0,
        };
        let new_size = Dimensions {
            height: 465.0,
            ..old_size
        };
        links.add([url.clone()], None);
        links.set_presented(MAIN_WINDOW, 1, old_size);
        links.finish(MAIN_WINDOW, 1).unwrap();
        links.add([url], None);

        links.track_restored_size(MAIN_WINDOW, 2);
        assert!(!links.initial_fit_is_deferred(MAIN_WINDOW));
        assert!(!links.record_resize(MAIN_WINDOW, old_size));
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 2, false, false),
            Some(false)
        );
        links.set_presented(MAIN_WINDOW, 2, new_size);
        assert!(!links.record_resize(MAIN_WINDOW, new_size));
        assert!(!links.can_fit(MAIN_WINDOW, Some(2), false));
        assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, None);
    }

    #[test]
    fn deferred_status_growth_keeps_the_first_fit_eligible_after_restore() {
        let mut links = PendingLinks::default();
        let url = url("https://example.com/");
        let old_size = Dimensions {
            width: 460.0,
            height: 640.0,
        };
        links.add([url.clone()], None);
        links.set_presented(MAIN_WINDOW, 1, old_size);
        links.finish(MAIN_WINDOW, 1).unwrap();
        links.add([url], None);
        links.track_restored_size(MAIN_WINDOW, 2);
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 2, true, false),
            Some(true)
        );
        links.defer_fit_growth(MAIN_WINDOW, 2, true, false);

        assert!(links.take_deferred_fit_growth(MAIN_WINDOW, Some(old_size)));
        assert!(!links.resume_initial_fit(MAIN_WINDOW, Some(old_size)));
        assert!(!links.record_resize(MAIN_WINDOW, old_size));
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 2, false, false),
            Some(false)
        );
        assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, None);
    }

    #[test]
    fn overlapping_status_and_list_growth_remain_grow_only_after_restoration() {
        let mut links = PendingLinks::default();
        links.add([url("https://example.com/")], None);
        let size = Dimensions {
            width: 460.0,
            height: 640.0,
        };
        links.set_presented(MAIN_WINDOW, 1, size);

        // A status update defers growth while maximized, then the candidate list grows.
        links.track_restored_size(MAIN_WINDOW, 1);
        links.defer_fit_growth(MAIN_WINDOW, 1, true, false);
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
            Some(true)
        );
        links.track_restored_size(MAIN_WINDOW, 1);
        assert!(!links.defer_initial_fit(MAIN_WINDOW, 1));
        links.defer_fit_growth(MAIN_WINDOW, 1, true, true);

        assert!(links.take_deferred_fit_growth(MAIN_WINDOW, Some(size)));
        assert!(!links.resume_initial_fit(MAIN_WINDOW, Some(size)));
        assert!(!links.record_resize(MAIN_WINDOW, size));
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
            Some(true)
        );
        assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, None);
    }

    #[test]
    fn candidate_growth_waits_for_restoration_on_the_same_picker() {
        let mut links = PendingLinks::default();
        let url = url("https://example.com/");
        links.add([url.clone(), url], None);
        links.defer_fit_growth(MAIN_WINDOW, 2, false, true);
        assert!(!links.fit_growth_is_deferred(MAIN_WINDOW));
        links.defer_fit_growth(MAIN_WINDOW, 1, false, true);
        assert!(links.fit_growth_is_deferred(MAIN_WINDOW));
        assert!(!links.take_deferred_fit_growth("picker-2", None));
        assert!(links.take_deferred_fit_growth(MAIN_WINDOW, None));
        assert!(!links.take_deferred_fit_growth(MAIN_WINDOW, None));
    }

    #[test]
    fn deferred_candidate_growth_uses_the_restored_size_as_its_baseline() {
        let previous = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        let restored = Dimensions {
            height: 500.0,
            ..previous
        };
        for (grow_only, grow_if_presented) in [(false, true), (true, false)] {
            for measured_size in [Some(restored), None] {
                let mut links = PendingLinks::default();
                links.add([url("https://example.com/")], None);
                links.set_presented(MAIN_WINDOW, 1, previous);
                links.track_restored_size(MAIN_WINDOW, 1);
                links.defer_fit_growth(MAIN_WINDOW, 1, grow_only, grow_if_presented);

                assert!(links.take_deferred_fit_growth(MAIN_WINDOW, measured_size));
                assert!(!links.record_resize(MAIN_WINDOW, restored));
                assert_eq!(links.get(MAIN_WINDOW).unwrap().preferred_size, None);
                assert_eq!(
                    links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
                    Some(true)
                );
                assert!(links.record_resize(MAIN_WINDOW, previous));
                assert_eq!(
                    links.get(MAIN_WINDOW).unwrap().preferred_size,
                    Some(previous)
                );
            }
        }
    }

    #[test]
    fn additional_choices_preserve_the_pending_placement_of_a_manually_sized_picker() {
        let mut links = PendingLinks::default();
        let size = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        let position = PhysicalPosition::new(120, 360);
        links.add([url("https://example.com/")], Some(size));
        links.set_presented(MAIN_WINDOW, 1, size);
        links.record_fit_failure(MAIN_WINDOW, 1, size, size, false, Some(position));
        links.track_restored_size(MAIN_WINDOW, 1);
        assert!(links.record_move(MAIN_WINDOW, position, true, false, Some(size)));
        assert_eq!(
            links.fit_growth_mode(MAIN_WINDOW, 1, false, true),
            Some(false)
        );
    }

    #[test]
    fn a_failed_initial_fit_can_be_retried_without_saving_it_as_a_preference() {
        let mut links = PendingLinks::default();
        links.add([url("https://example.com/")], None);
        let initial = Dimensions {
            width: 460.0,
            height: 465.0,
        };
        let target = Dimensions {
            width: 460.0,
            height: 550.0,
        };
        links.track_loading_size(MAIN_WINDOW, 1, initial);
        links.set_presented(MAIN_WINDOW, 1, target);
        assert!(!links.can_fit(MAIN_WINDOW, Some(1), false));

        links.record_fit_failure(MAIN_WINDOW, 1, target, initial, false, None);
        assert!(links.can_fit(MAIN_WINDOW, Some(1), false));
        assert!(!links.record_resize(MAIN_WINDOW, initial));
        assert!(links.get(MAIN_WINDOW).unwrap().preferred_size.is_none());

        links.set_presented(MAIN_WINDOW, 1, target);
        assert!(!links.record_resize(MAIN_WINDOW, target));
        assert!(!links.can_fit(MAIN_WINDOW, Some(1), false));
    }

    #[test]
    fn recovers_failed_windows_even_when_the_occupied_main_picker_is_hidden() {
        let mut links = PendingLinks::default();
        let first = url("https://example.com/first");
        let second = url("https://example.com/second");
        let third = url("https://example.com/third");
        links.add([first.clone(), second.clone(), third], None);
        assert_eq!(links.close_request(MAIN_WINDOW), PickerClose::Hide);

        assert_eq!(
            links.recover_window("picker-2", None, true),
            PickerRecovery::ShowMain
        );
        assert_eq!(links.get(MAIN_WINDOW).unwrap().url, first);
        assert_eq!(
            links.recover_window("picker-3", None, false),
            PickerRecovery::UpdateWaiting(1, 2)
        );

        links.finish(MAIN_WINDOW, 1).unwrap();
        assert!(links.show_next_deferred(None));
        assert_eq!(links.get(MAIN_WINDOW).unwrap().url, second);
    }

    #[test]
    fn repeated_native_close_cannot_discard_a_link_that_has_not_rendered() {
        let mut links = PendingLinks::default();
        let address = url("https://example.com/");
        links.add([address.clone(), address], None);
        assert_eq!(links.close_request("picker-2"), PickerClose::Finish(2));
        assert_eq!(links.close_request(MAIN_WINDOW), PickerClose::Hide);
        assert_eq!(links.get(MAIN_WINDOW).unwrap().id, 1);
        assert!(!links.defer("picker-2", None));
        links.confirm_main_render(1);
        assert_eq!(links.close_request(MAIN_WINDOW), PickerClose::Finish(1));
        links.finish(MAIN_WINDOW, 1).unwrap();
        assert!(links.show_next_deferred(None));
        links.confirm_main_render(1);
        assert_eq!(links.close_request(MAIN_WINDOW), PickerClose::Hide);
        assert_eq!(links.get(MAIN_WINDOW).unwrap().id, 2);
        links.confirm_main_render(2);
        assert_eq!(links.close_request(MAIN_WINDOW), PickerClose::Finish(2));
    }

    #[test]
    fn immediately_recovers_a_failed_window_if_the_main_picker_is_free() {
        let mut links = PendingLinks::default();
        let address = url("https://example.com/");
        links.add([address.clone(), address.clone()], None);
        links.finish(MAIN_WINDOW, 1).unwrap();
        assert!(links.defer("picker-2", None));
        assert_eq!(links.get_with_id(MAIN_WINDOW, 2).unwrap().url, address);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accepts_only_local_html_documents() {
        let mut links = PendingLinks::default();
        assert!(links
            .add(
                [
                    url("file://server/share/index.html"),
                    url("file:///tmp/image.png"),
                ],
                None
            )
            .is_empty());
        let windows = links.add(
            [
                url("file:///tmp/Test%20Page.HTML"),
                url("file:///tmp/test.xhtml"),
            ],
            None,
        );
        assert_eq!(windows.len(), 2);
        assert!(links
            .get(MAIN_WINDOW)
            .unwrap()
            .url
            .as_str()
            .ends_with("Test%20Page.HTML"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accepts_short_shtml_and_xhtml_extensions_registered_by_macos() {
        let mut links = PendingLinks::default();
        let windows = links.add(
            [
                url("file:///tmp/example.SHTM"),
                url("file:///tmp/example.xhtm"),
            ],
            None,
        );
        assert_eq!(windows.len(), 2);
    }
}
