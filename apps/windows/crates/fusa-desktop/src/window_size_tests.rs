use super::*;
use std::time::Duration;
use tauri::PhysicalPosition;

type EventHandler = Box<dyn Fn(&WindowEvent) + Send>;

#[derive(Clone)]
struct TestWindow {
    work_area: Arc<Mutex<PhysicalSize<u32>>>,
    listener: Arc<Mutex<Option<EventHandler>>>,
    floors: mpsc::Sender<LogicalSize<f64>>,
}

impl SizingWindow for TestWindow {
    fn screen(&self) -> tauri::Result<Option<WindowScreen>> {
        Ok(Some(WindowScreen {
            scale: 1.0,
            inner: PhysicalSize::new(900, 510),
            border_x: 0,
            border_y: 0,
            work: Some(PhysicalRect {
                position: PhysicalPosition::new(0, 0),
                size: *self.work_area.lock().unwrap(),
            }),
        }))
    }

    fn grow_to(&self, _: &WindowScreen, _: LogicalSize<f64>) -> tauri::Result<bool> {
        Ok(true)
    }

    fn set_floor(&self, floor: LogicalSize<f64>) -> tauri::Result<()> {
        self.floors.send(floor).unwrap();
        Ok(())
    }

    fn on_window_event(&self, handler: impl Fn(&WindowEvent) + Send + 'static) {
        *self.listener.lock().unwrap() = Some(Box::new(handler));
    }
}

#[test]
fn moving_back_to_a_larger_monitor_reapplies_the_requested_xl_floor() {
    let (floors, applied) = mpsc::channel();
    let window = TestWindow {
        work_area: Arc::new(Mutex::new(PhysicalSize::new(1440, 900))),
        listener: Arc::default(),
        floors,
    };
    let sizing = WindowSizeRequests::default();
    sizing
        .request(
            &window,
            &DesktopContract::embedded().unwrap(),
            WindowMinimum {
                width: 1120.0,
                height: 560.0,
            },
        )
        .unwrap();
    assert_eq!(applied.try_recv().unwrap(), LogicalSize::new(1120.0, 560.0));

    let listener = window
        .listener
        .lock()
        .unwrap()
        .take()
        .expect("registered window listener");
    for (work_width, work_height, x, expected) in [
        (900, 510, 1440, LogicalSize::new(900.0, 510.0)),
        (1440, 900, 0, LogicalSize::new(1120.0, 560.0)),
    ] {
        *window.work_area.lock().unwrap() = PhysicalSize::new(work_width, work_height);
        listener(&WindowEvent::Moved(PhysicalPosition::new(x, 0)));
        assert_eq!(
            applied
                .recv_timeout(Duration::from_secs(5))
                .expect("floor after moving between monitors"),
            expected
        );
    }
}
