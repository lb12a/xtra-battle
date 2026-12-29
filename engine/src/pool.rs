//! Worker threads with a live limit and duty cycle.

use serde_json::Value;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub trait Job: Send + Sync {
    fn id(&self) -> &Value;
    fn prio(&self) -> i64;
    /// The next piece of work, `None` once all are handed out.
    fn take(&self) -> Option<usize>;
    fn run(&self, k: usize);
    fn cancel(&self);
}

pub struct Pool {
    jobs: Mutex<Vec<Arc<dyn Job>>>,
    cv: Condvar,
    limit: AtomicUsize,
    busy: AtomicUsize,
    /// Working share of each thread's time, in thousandths.
    duty: AtomicUsize,
    games: AtomicU64,
    max: usize,
}

impl Pool {
    pub fn start(max: usize) -> Arc<Pool> {
        let p = Arc::new(Pool { jobs: Mutex::default(), cv: Condvar::new(), limit: AtomicUsize::new(max.div_ceil(2)), busy: AtomicUsize::new(0), duty: AtomicUsize::new(1000), games: AtomicU64::new(0), max });
        for k in 0..max {
            let p = p.clone();
            std::thread::Builder::new().stack_size(8 << 20).name(format!("sim-{k}")).spawn(move || p.work(k)).expect("worker thread");
        }
        p
    }

    pub fn config(&self, threads: usize, duty: f64) {
        self.limit.store(threads.clamp(1, self.max), Ordering::Relaxed);
        self.duty.store((duty.clamp(0.05, 1.0) * 1000.0) as usize, Ordering::Relaxed);
        self.cv.notify_all();
    }

    pub fn limit(&self) -> usize {
        self.limit.load(Ordering::Relaxed)
    }
    pub fn busy(&self) -> usize {
        self.busy.load(Ordering::Relaxed)
    }
    pub fn finished(&self) -> u64 {
        self.games.load(Ordering::Relaxed)
    }

    pub fn push(&self, j: Arc<dyn Job>) {
        let mut g = self.jobs.lock().unwrap();
        g.push(j);
        g.sort_by_key(|j| -j.prio());
        drop(g);
        self.cv.notify_all();
    }

    pub fn cancel(&self, id: &Value) {
        for j in self.jobs.lock().unwrap().iter().filter(|j| j.id() == id) {
            j.cancel();
        }
    }

    fn work(&self, me: usize) {
        loop {
            let (job, k) = {
                let mut g = self.jobs.lock().unwrap();
                loop {
                    if me < self.limit() {
                        let mut hit = None;
                        while let Some(j) = g.first() {
                            if let Some(k) = j.take() {
                                hit = Some((j.clone(), k));
                                break;
                            }
                            g.remove(0);
                        }
                        if let Some(h) = hit {
                            break h;
                        }
                    }
                    g = self.cv.wait_timeout(g, Duration::from_millis(500)).unwrap().0;
                }
            };
            self.busy.fetch_add(1, Ordering::Relaxed);
            let t = Instant::now();
            job.run(k);
            self.games.fetch_add(1, Ordering::Relaxed);
            self.busy.fetch_sub(1, Ordering::Relaxed);
            let duty = self.duty.load(Ordering::Relaxed);
            if duty < 1000 && job.prio() < 50 {
                std::thread::sleep(t.elapsed().mul_f64((1000 - duty) as f64 / duty as f64).min(Duration::from_millis(400)));
            }
        }
    }
}
