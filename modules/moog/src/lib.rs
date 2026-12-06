use wasm_bindgen::prelude::*;

/// Maximum value of the pre-computed `f` coefficient used by the filter.
/// Mirrors the `(cutoff * 1.16).clamp(0.0, 0.99)` calculation in `process_vec`.
const MAX_F: f32 = 0.99;

/// Maximum value of the feedback coefficient `fb`.
/// Mirrors the `fb.clamp(0.0, 0.95)` calculation in `process_vec`.
const MAX_FB: f32 = 0.95;

/// Largest cutoff that still maps to a legal `f` coefficient.
const MAX_CUTOFF: f32 = MAX_F / 1.16;

/// Convert a cutoff into the `f` coefficient used by the filter.
/// This is the same calculation as in `process_vec` so setter clamping and
/// processing always agree.
fn cutoff_to_f(cutoff: f32) -> f32 {
    (cutoff * 1.16).clamp(0.0, MAX_F)
}

/// Clamp a user supplied cutoff so the resulting `f` coefficient is legal.
fn clamp_cutoff(cutoff: f32) -> f32 {
    cutoff.clamp(0.0, MAX_CUTOFF)
}

/// Largest resonance whose `fb` coefficient can stay within the legal range
/// for any cutoff: `fb = resonance * (1 - 0.15 * f^2)` and `f <= MAX_F`.
/// Using a single global bound (instead of one derived from the current
/// cutoff) keeps the assignment non-sticky: moving the cutoff can never
/// silently shrink a resonance value that the caller set earlier.
const MAX_RESONANCE: f32 = MAX_FB / (1.0 - 0.15 * MAX_F * MAX_F);

/// Clamp a user supplied resonance so `fb` stays within the legal range
/// regardless of the current cutoff.
fn clamp_resonance(resonance: f32) -> f32 {
    resonance.clamp(0.0, MAX_RESONANCE)
}

#[wasm_bindgen]
pub struct MoogModule {
    cutoff: f32,
    resonance: f32,

    // Input and output
    in1: f32,
    in2: f32,
    in3: f32,
    in4: f32,
    out1: f32,
    out2: f32,
    out3: f32,
    out4: f32,
}

#[wasm_bindgen]
impl MoogModule {
    pub fn new(cutoff: f32, resonance: f32) -> MoogModule {
        MoogModule {
            cutoff: clamp_cutoff(cutoff),
            resonance: clamp_resonance(resonance),
            in1: 0.0,
            in2: 0.0,
            in3: 0.0,
            in4: 0.0,
            out1: 0.0,
            out2: 0.0,
            out3: 0.0,
            out4: 0.0,
        }
    }

    /// Update the filter cutoff at runtime.
    ///
    /// The value is clamped to the legal range using the same `f` calculation
    /// as [`MoogModule::process_vec`]. Non-finite input is ignored rather than
    /// mapped to an endpoint, so one bad parameter message can't silence the
    /// filter. Filter history (`in1..in4`, `out1..out4`) is intentionally left
    /// untouched so the state stays continuous while sweeping parameters
    /// during audio playback.
    pub fn set_cutoff(&mut self, cutoff: f32) {
        if cutoff.is_finite() {
            self.cutoff = clamp_cutoff(cutoff);
        }
    }

    /// Update the filter resonance (feedback) at runtime.
    ///
    /// The value is clamped so the `fb` coefficient stays within the same
    /// range `process_vec` clamps to. Filter history is preserved.
    pub fn set_resonance(&mut self, resonance: f32) {
        if resonance.is_finite() {
            self.resonance = clamp_resonance(resonance);
        }
    }

    pub fn process(&mut self, samples: &js_sys::Float32Array) -> js_sys::Float32Array {
        let samples_vec: Vec<f32> = samples.to_vec();
        let output = self.process_vec(samples_vec);
        js_sys::Float32Array::from(&output[..])
    }

    pub fn process_vec(&mut self, mut samples: Vec<f32>) -> Vec<f32> {
        let f = cutoff_to_f(self.cutoff);
        let input_factor = 0.35013 * (f * f) * (f * f);
        let fb = (self.resonance * (1.0 - 0.15 * f * f)).clamp(0.0, MAX_FB);

        // Loop over samples and apply moog filter
        for sample in samples.iter_mut() {
            let mut base = *sample;
            base -= self.out4 * fb;
            base *= input_factor;

            // Add stability check
            // Was having an issue where it increments to infinity sometimes
            // if !base.is_finite() {
            //     base = 0.0;
            // }

            // Pole 1
            self.out1 = base + 0.3 * self.in1 + (1.0 - f) * self.out1;
            self.in1 = base;

            // Pole 2
            self.out2 = self.out1 + 0.3 * self.in2 + (1.0 - f) * self.out2;
            self.in2 = self.out1;

            // Pole 3
            self.out3 = self.out2 + 0.3 * self.in3 + (1.0 - f) * self.out3;
            self.in3 = self.out2;

            // Pole 4
            self.out4 = self.out3 + 0.3 * self.in4 + (1.0 - f) * self.out4;
            self.in4 = self.out3;

            *sample = self.out4.clamp(-1.0, 1.0);
        }

        samples
    }
}
