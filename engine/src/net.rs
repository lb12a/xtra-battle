//! The learned model: a small value network (shared per-Pokémon encoder, sum
//! pooling, antisymmetric head) and a linear action prior. Inference is plain
//! Rust; training is Adam on a logistic loss, sharded over threads.

use crate::ctx::{MAXM, N_GLOB, N_MON};
use crate::policy::{HAND_WEIGHTS, N_ACT};
use std::io::{Read, Write};

pub const H1: usize = 32;
pub const H2: usize = 48;
const IN2: usize = 4 * H1 + N_GLOB;
pub const N_PARAMS: usize = N_MON * H1 + H1 + IN2 * H2 + H2 + H2 + 1;

#[derive(Clone)]
pub struct Model {
    pub trained: bool,
    pub w: Vec<f32>,
    pub pol: [f32; N_ACT],
}

impl Model {
    /// Equal weights, equal number.
    pub fn fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::hash::DefaultHasher::new();
        for x in self.w.iter().chain(&self.pol) {
            x.to_bits().hash(&mut h);
        }
        h.finish()
    }
}

const O_B1: usize = N_MON * H1;
const O_W2: usize = O_B1 + H1;
const O_B2: usize = O_W2 + IN2 * H2;
const O_W3: usize = O_B2 + H2;
const O_B3: usize = O_W3 + H2;

/// One training position, seen from side 0. Features are quantised by 1/64.
#[derive(Clone)]
pub struct Sample {
    pub n: [u8; 2],
    pub active: [u8; 2],
    pub mon: Vec<i8>,
    pub glob: [[i8; N_GLOB]; 2],
    /// Outcome for side 0 (1, 0.5, 0) and the search's own estimate.
    pub z: f32,
    pub v: f32,
}

#[inline]
fn q(x: f32) -> i8 {
    (x * 64.0).round().clamp(-127.0, 127.0) as i8
}

impl Sample {
    pub fn new(n: [usize; 2], active: [u8; 2], mon: &[[[f32; N_MON]; MAXM]; 2], glob: &[[f32; N_GLOB]; 2], v: f32) -> Sample {
        let mut m = Vec::with_capacity((n[0] + n[1]) * N_MON);
        for s in 0..2 {
            for x in 0..n[s] {
                m.extend(mon[s][x].iter().map(|&f| q(f)));
            }
        }
        let g = [0, 1].map(|s| {
            let mut o = [0i8; N_GLOB];
            for k in 0..N_GLOB {
                o[k] = q(glob[s][k]);
            }
            o
        });
        Sample { n: [n[0] as u8, n[1] as u8], active, mon: m, glob: g, z: 0.5, v }
    }
}

struct Rng(u64);
impl Rng {
    fn f(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 40) as f32 / (1u64 << 24) as f32
    }
}

#[inline]
pub fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

impl Model {
    pub fn hand() -> Model {
        let mut r = Rng(0x9E37_79B9_7F4A_7C15);
        let mut w = vec![0.0; N_PARAMS];
        let mut init = |o: usize, n: usize, fan: usize| {
            let k = (2.0 / fan as f32).sqrt();
            for x in &mut w[o..o + n] {
                *x = (r.f() + r.f() + r.f() - 1.5) * k * 1.4;
            }
        };
        init(0, N_MON * H1, N_MON);
        init(O_W2, IN2 * H2, IN2);
        init(O_W3, H2, H2 * 4);
        Model { trained: false, w, pol: HAND_WEIGHTS }
    }

    pub fn save(&self, path: &str) -> std::io::Result<()> {
        let tmp = format!("{path}.tmp");
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(b"XTRANET1")?;
        for v in [N_MON as u32, N_GLOB as u32, H1 as u32, H2 as u32, N_ACT as u32] {
            f.write_all(&v.to_le_bytes())?;
        }
        for v in self.w.iter().chain(self.pol.iter()) {
            f.write_all(&v.to_le_bytes())?;
        }
        f.sync_all()?;
        drop(f);
        std::fs::rename(tmp, path)
    }

    pub fn load(path: &str) -> Result<Model, String> {
        let mut b = Vec::new();
        std::fs::File::open(path).and_then(|mut f| f.read_to_end(&mut b)).map_err(|e| format!("{path}: {e}"))?;
        let want = [N_MON as u32, N_GLOB as u32, H1 as u32, H2 as u32, N_ACT as u32];
        if b.len() != 28 + 4 * (N_PARAMS + N_ACT) || &b[..8] != b"XTRANET1" {
            return Err(format!("{path}: not a model of this version"));
        }
        for (k, w) in want.iter().enumerate() {
            if u32::from_le_bytes(b[8 + 4 * k..12 + 4 * k].try_into().unwrap()) != *w {
                return Err(format!("{path}: model shape differs"));
            }
        }
        let vals: Vec<f32> = b[28..].chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect();
        if vals.iter().any(|v| !v.is_finite()) {
            return Err(format!("{path}: broken weights"));
        }
        let mut pol = [0.0; N_ACT];
        pol.copy_from_slice(&vals[N_PARAMS..]);
        Ok(Model { trained: true, w: vals[..N_PARAMS].to_vec(), pol })
    }

    fn encode(&self, f: &[f32; N_MON], out: &mut [f32; H1]) {
        out.copy_from_slice(&self.w[O_B1..O_B1 + H1]);
        for (k, &x) in f.iter().enumerate() {
            if x != 0.0 {
                let row = &self.w[k * H1..(k + 1) * H1];
                for (o, w) in out.iter_mut().zip(row) {
                    *o += x * w;
                }
            }
        }
        for o in out.iter_mut() {
            *o = o.max(0.0);
        }
    }

    fn head(&self, x: &[f32; IN2]) -> f32 {
        let mut h = [0.0f32; H2];
        h.copy_from_slice(&self.w[O_B2..O_B2 + H2]);
        for (k, &v) in x.iter().enumerate() {
            if v != 0.0 {
                let row = &self.w[O_W2 + k * H2..O_W2 + (k + 1) * H2];
                for (o, w) in h.iter_mut().zip(row) {
                    *o += v * w;
                }
            }
        }
        let mut s = 0.0;
        for (o, w) in h.iter().zip(&self.w[O_W3..O_W3 + H2]) {
            s += o.max(0.0) * w;
        }
        s
    }

    /// Win probability of side 0.
    pub fn value(&self, n: [usize; 2], active: [u8; 2], mon: &[[[f32; N_MON]; MAXM]; 2], glob: &[[f32; N_GLOB]; 2]) -> f32 {
        let mut pool = [[[0.0f32; H1]; 2]; 2];
        let mut e = [0.0f32; H1];
        for s in 0..2 {
            for x in 0..n[s] {
                if mon[s][x][1] == 0.0 {
                    continue;
                }
                self.encode(&mon[s][x], &mut e);
                let p = &mut pool[s][usize::from(active[s] >> x & 1 == 0)];
                for (a, b) in p.iter_mut().zip(&e) {
                    *a += b;
                }
            }
        }
        sigmoid(self.head(&join(&pool, glob, 0)) - self.head(&join(&pool, glob, 1)))
    }
}

fn join(pool: &[[[f32; H1]; 2]; 2], glob: &[[f32; N_GLOB]; 2], s: usize) -> [f32; IN2] {
    let mut x = [0.0; IN2];
    x[..H1].copy_from_slice(&pool[s][0]);
    x[H1..2 * H1].copy_from_slice(&pool[s][1]);
    x[2 * H1..3 * H1].copy_from_slice(&pool[1 - s][0]);
    x[3 * H1..4 * H1].copy_from_slice(&pool[1 - s][1]);
    x[4 * H1..].copy_from_slice(&glob[s]);
    x
}

/// Adds one sample's gradient to `g`; returns its logistic loss.
fn backprop(m: &Model, s: &Sample, mix: f32, g: &mut [f32]) -> f32 {
    let mut f = [[[0.0f32; N_MON]; MAXM]; 2];
    let mut enc = [[[0.0f32; H1]; MAXM]; 2];
    let mut pool = [[[0.0f32; H1]; 2]; 2];
    let mut o = 0;
    for a in 0..2 {
        for x in 0..s.n[a] as usize {
            for k in 0..N_MON {
                f[a][x][k] = s.mon[o + k] as f32 / 64.0;
            }
            o += N_MON;
            if f[a][x][1] == 0.0 {
                continue;
            }
            m.encode(&f[a][x], &mut enc[a][x]);
            let p = &mut pool[a][usize::from(s.active[a] >> x & 1 == 0)];
            for (u, v) in p.iter_mut().zip(&enc[a][x]) {
                *u += v;
            }
        }
    }
    let glob = s.glob.map(|g| g.map(|v| v as f32 / 64.0));
    let xs = [join(&pool, &glob, 0), join(&pool, &glob, 1)];
    let mut hs = [[0.0f32; H2]; 2];
    let mut out = [0.0f32; 2];
    for t in 0..2 {
        hs[t].copy_from_slice(&m.w[O_B2..O_B2 + H2]);
        for (k, &v) in xs[t].iter().enumerate() {
            if v != 0.0 {
                for (h, w) in hs[t].iter_mut().zip(&m.w[O_W2 + k * H2..O_W2 + (k + 1) * H2]) {
                    *h += v * w;
                }
            }
        }
        for (h, w) in hs[t].iter_mut().zip(&m.w[O_W3..O_W3 + H2]) {
            *h = h.max(0.0);
            out[t] += *h * w;
        }
    }
    let p = sigmoid(out[0] - out[1]);
    let y = (1.0 - mix) * s.z + mix * s.v;
    let d = p - y;
    let mut dpool = [[[0.0f32; H1]; 2]; 2];
    for t in 0..2 {
        let sg = if t == 0 { d } else { -d };
        let mut dh = [0.0f32; H2];
        for k in 0..H2 {
            if hs[t][k] > 0.0 {
                g[O_W3 + k] += sg * hs[t][k];
                dh[k] = sg * m.w[O_W3 + k];
                g[O_B2 + k] += dh[k];
            }
        }
        for (k, &v) in xs[t].iter().enumerate() {
            let row = O_W2 + k * H2;
            if v != 0.0 {
                for (a, b) in g[row..row + H2].iter_mut().zip(&dh) {
                    *a += v * b;
                }
            }
            if k < 4 * H1 {
                let back: f32 = m.w[row..row + H2].iter().zip(&dh).map(|(w, b)| w * b).sum();
                let (who, which) = match k / H1 {
                    0 => (t, 0),
                    1 => (t, 1),
                    2 => (1 - t, 0),
                    _ => (1 - t, 1),
                };
                dpool[who][which][k % H1] += back;
            }
        }
    }
    for a in 0..2 {
        for x in 0..s.n[a] as usize {
            if f[a][x][1] == 0.0 {
                continue;
            }
            let dp = &dpool[a][usize::from(s.active[a] >> x & 1 == 0)];
            let mut de = [0.0f32; H1];
            for k in 0..H1 {
                if enc[a][x][k] > 0.0 {
                    de[k] = dp[k];
                    g[O_B1 + k] += de[k];
                }
            }
            for k in 0..N_MON {
                let v = f[a][x][k];
                if v != 0.0 {
                    for (u, w) in g[k * H1..(k + 1) * H1].iter_mut().zip(&de) {
                        *u += v * w;
                    }
                }
            }
        }
    }
    let y0 = s.z.clamp(0.0, 1.0);
    let p = p.clamp(1e-5, 1.0 - 1e-5);
    -(y0 * p.ln() + (1.0 - y0) * (1.0 - p).ln())
}

pub fn loss(m: &Model, data: &[&Sample]) -> (f32, f32) {
    let mut g = vec![0.0; N_PARAMS];
    let (mut l, mut acc, mut n) = (0.0, 0.0, 0.0f32);
    for s in data {
        let x = backprop(m, s, 0.0, &mut g);
        l += x;
        if s.z != 0.5 {
            // loss < ln 2 exactly when the favourite won
            acc += (x < core::f32::consts::LN_2) as u8 as f32;
            n += 1.0;
        }
    }
    (l / data.len().max(1) as f32, acc / n.max(1.0))
}

pub struct TrainOpts {
    pub epochs: usize,
    pub batch: usize,
    pub lr: f32,
    pub mix: f32,
    pub threads: usize,
    pub seed: u64,
}

/// Trains on `data` (already split from the held-out part by the caller).
pub fn train(m: &mut Model, data: &[Sample], o: &TrainOpts) {
    let (mut m1, mut m2) = (vec![0.0f32; N_PARAMS], vec![0.0f32; N_PARAMS]);
    let mut order: Vec<u32> = (0..data.len() as u32).collect();
    let mut r = Rng(o.seed | 1);
    let mut step = 0i32;
    let total = (o.epochs * data.len().div_ceil(o.batch)).max(1) as f32;
    for _ in 0..o.epochs {
        for i in (1..order.len()).rev() {
            let j = (r.f() * (i + 1) as f32) as usize;
            order.swap(i, j.min(i));
        }
        for chunk in order.chunks(o.batch) {
            let part = chunk.len().div_ceil(o.threads.max(1));
            let model = &*m;
            let grads: Vec<Vec<f32>> = std::thread::scope(|sc| {
                let hs: Vec<_> = chunk
                    .chunks(part)
                    .map(|c| {
                        sc.spawn(move || {
                            let mut g = vec![0.0; N_PARAMS];
                            for &i in c {
                                backprop(model, &data[i as usize], o.mix, &mut g);
                            }
                            g
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).collect()
            });
            step += 1;
            let lr = o.lr * (1.0 - 0.9 * step as f32 / total) * (1.0 - 0.999f32.powi(step)).sqrt() / (1.0 - 0.9f32.powi(step));
            let k = 1.0 / chunk.len() as f32;
            for p in 0..N_PARAMS {
                let g: f32 = grads.iter().map(|g| g[p]).sum::<f32>() * k;
                m1[p] = 0.9 * m1[p] + 0.1 * g;
                m2[p] = 0.999 * m2[p] + 0.001 * g * g;
                m.w[p] -= lr * (m1[p] / (m2[p].sqrt() + 1e-8) + if p < O_B3 { 1e-5 * m.w[p] } else { 0.0 });
            }
        }
    }
    m.trained = true;
}

/// One slot decision for the action prior: candidate features and the search's
/// marginal probabilities.
#[derive(Clone)]
pub struct ActSample {
    pub phi: Vec<[f32; N_ACT]>,
    pub p: Vec<f32>,
}

/// Fits the linear prior to the search policy (cross entropy), pulled towards
/// the starting weights so rare features stay sane.
pub fn train_prior(pol: &mut [f32; N_ACT], data: &[ActSample], epochs: usize, lr: f32) -> (f32, f32) {
    let ce = |w: &[f32; N_ACT]| {
        let mut t = 0.0;
        for s in data {
            let l = softmax(w, &s.phi);
            t -= s.p.iter().zip(&l).map(|(p, q)| p * q.max(1e-6).ln()).sum::<f32>();
        }
        t / data.len().max(1) as f32
    };
    let before = ce(pol);
    let start = *pol;
    for e in 0..epochs {
        let lr = lr / (1.0 + e as f32);
        for s in data {
            let l = softmax(pol, &s.phi);
            for (k, phi) in s.phi.iter().enumerate() {
                let d = s.p[k] - l[k];
                for q in 0..N_ACT {
                    pol[q] += lr * d * phi[q];
                }
            }
        }
        for q in 0..N_ACT {
            pol[q] += 0.02 * (start[q] - pol[q]);
        }
    }
    (before, ce(pol))
}

fn softmax(w: &[f32; N_ACT], phi: &[[f32; N_ACT]]) -> Vec<f32> {
    let l: Vec<f32> = phi.iter().map(|p| p.iter().zip(w).map(|(a, b)| a * b).sum()).collect();
    let m = l.iter().copied().fold(f32::MIN, f32::max);
    let e: Vec<f32> = l.iter().map(|x| (x - m).exp()).collect();
    let s: f32 = e.iter().sum();
    e.iter().map(|x| x / s).collect()
}
