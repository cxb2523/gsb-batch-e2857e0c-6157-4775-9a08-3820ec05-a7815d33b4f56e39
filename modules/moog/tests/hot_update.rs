use clawdio_moog::MoogModule;
use test_helpers::signal::generate_sine_wave;

/// Number of samples in each processing batch. Matches the AudioWorklet's
/// typical 128 sample render quantum.
const BATCH: usize = 128;

fn rms(samples: &[f32]) -> f32 {
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    (sum / samples.len() as f32).sqrt()
}

fn sine(samples: usize, freq: f32) -> Vec<f32> {
    (0..samples)
        .map(|i| (i as f32 * freq).sin())
        .collect()
}

#[test]
fn test_set_cutoff_keeps_history_continuous() {
    // Feed a sine wave so the filter has non-zero history, then switch the
    // cutoff and feed silence. If the state was reset, the output would drop
    // to exactly zero immediately. If the state is preserved, the filter
    // keeps ringing down from the energy already stored in the poles.
    let mut filter = MoogModule::new(0.4, 0.6);

    let warmup = sine(BATCH, 0.2);
    let output = filter.process_vec(warmup);
    let last_warmup = *output.last().expect("warmup produced samples");
    assert!(last_warmup.abs() > 0.01, "warmup should leave energy in the filter");

    filter.set_cutoff(0.9);

    let silence = vec![0.0; BATCH];
    let output = filter.process_vec(silence);

    // History preserved => first sample after the change still carries the
    // tail of the previous signal (it isn't hard reset to 0).
    assert!(
        output[0].abs() > 1e-4,
        "filter state was reset by set_cutoff: {}",
        output[0]
    );
    // ... and it decays towards silence (the filter is still stable).
    assert!(
        output[BATCH - 1].abs() < output[0].abs(),
        "filter did not decay after cutoff change"
    );
}

#[test]
fn test_set_resonance_keeps_history_continuous() {
    let mut filter = MoogModule::new(0.4, 0.6);

    let warmup = sine(BATCH, 0.2);
    let output = filter.process_vec(warmup);
    assert!(*output.last().unwrap() != 0.0);

    filter.set_resonance(0.95);

    let silence = vec![0.0; BATCH];
    let output = filter.process_vec(silence);

    assert!(
        output[0].abs() > 1e-4,
        "filter state was reset by set_resonance: {}",
        output[0]
    );
}

#[test]
fn test_hot_cutoff_change_alters_output() {
    // A tone near the low cutoff is heavily attenuated; opening the cutoff
    // should let much more of it through on the next batches.
    let cutoff_closed = 0.05;
    let cutoff_open = 0.85;
    let tone = sine(BATCH * 4, 0.5);

    let mut filter = MoogModule::new(cutoff_closed, 0.2);
    let first = filter.process_vec(tone.clone());
    let closed_rms = rms(&first[BATCH..]);

    // Hot update of the parameter during audio playback.
    filter.set_cutoff(cutoff_open);

    let second = filter.process_vec(tone.clone());
    let open_rms = rms(&second[BATCH..]);

    assert!(
        open_rms > closed_rms * 1.5,
        "hot cutoff update did not change output: closed rms {} vs open rms {}",
        closed_rms,
        open_rms
    );
}

#[test]
fn test_hot_resonance_change_alters_output() {
    // Strong resonance boosts the energy around the cutoff frequency.
    let resonance_low = 0.1;
    let resonance_high = 0.95;
    let tone = sine(BATCH * 4, 0.3);

    let mut filter = MoogModule::new(0.35, resonance_low);
    let first = filter.process_vec(tone.clone());
    let low_rms = rms(&first[BATCH..]);

    filter.set_resonance(resonance_high);

    let second = filter.process_vec(tone.clone());
    let high_rms = rms(&second);

    assert!(
        (high_rms - low_rms).abs() > 1e-3,
        "hot resonance update did not change output: {} vs {}",
        low_rms,
        high_rms
    );
}

#[test]
fn test_setters_accept_silence_without_noise() {
    // Changing parameters while the input is silent must not inject any
    // signal of its own (the filter is not re-initialised to anything).
    let mut filter = MoogModule::new(0.2, 0.5);

    for cutoff in [0.9, 0.05, 0.5] {
        filter.set_cutoff(cutoff);
        let out = filter.process_vec(vec![0.0; BATCH]);
        for sample in out {
            assert!(sample.abs() < 1e-6, "silence produced {}", sample);
        }
    }
}

#[test]
fn test_cutoff_is_clamped_like_process_vec() {
    // `process_vec` clamps `(cutoff * 1.16)` to [0.0, 0.99]. Values outside
    // that range must behave exactly like the clamped extremes.
    let max_cutoff = 0.99 / 1.16;
    let input = sine(BATCH * 2, 0.2);

    let mut high = MoogModule::new(100.0, 0.5);
    let mut at_max = MoogModule::new(max_cutoff, 0.5);
    let a = high.process_vec(input.clone());
    let b = at_max.process_vec(input.clone());
    for (x, y) in a.iter().zip(b.iter()) {
        assert!((x - y).abs() < 1e-6, "clamped cutoff diverges: {} vs {}", x, y);
    }

    let mut negative = MoogModule::new(-5.0, 0.5);
    let mut at_zero = MoogModule::new(0.0, 0.5);
    let a = negative.process_vec(input.clone());
    let b = at_zero.process_vec(input.clone());
    for (x, y) in a.iter().zip(b.iter()) {
        assert!((x - y).abs() < 1e-6, "negative cutoff diverges: {} vs {}", x, y);
    }

    // The same clamping applies when setting at runtime.
    let mut filter = MoogModule::new(0.1, 0.5);
    filter.set_cutoff(100.0);
    let a = filter.process_vec(input.clone());

    let mut reference = MoogModule::new(0.1, 0.5);
    reference.set_cutoff(max_cutoff);
    let b = reference.process_vec(input);

    for (x, y) in a.iter().zip(b.iter()) {
        assert!((x - y).abs() < 1e-6, "runtime cutoff clamp diverges: {} vs {}", x, y);
    }
}

#[test]
fn test_resonance_is_clamped_like_process_vec() {
    // `fb` is clamped to [0.0, 0.95], so the largest usable resonance is the
    // one whose feedback still reaches 0.95 at the highest legal cutoff.
    let input = sine(BATCH * 2, 0.3);
    let max_f: f32 = 0.99;
    let max_resonance = 0.95 / (1.0 - 0.15 * max_f * max_f);

    let mut huge = MoogModule::new(0.4, 10_000.0);
    let mut at_max = MoogModule::new(0.4, max_resonance);
    let a = huge.process_vec(input.clone());
    let b = at_max.process_vec(input.clone());
    for (x, y) in a.iter().zip(b.iter()) {
        assert!((x - y).abs() < 1e-5, "clamped resonance diverges: {} vs {}", x, y);
    }

    // Setting the cutoff later must not silently shrink a stored resonance
    // (resonance clamping is not derived from the current cutoff).
    let mut runtime = MoogModule::new(0.4, 0.1);
    runtime.set_resonance(10_000.0);
    runtime.set_cutoff(0.1);
    runtime.set_cutoff(0.4);
    let a = runtime.process_vec(input.clone());

    let mut reference = MoogModule::new(0.4, 0.1);
    reference.set_resonance(max_resonance);
    let b = reference.process_vec(input);

    for (x, y) in a.iter().zip(b.iter()) {
        assert!((x - y).abs() < 1e-5, "runtime resonance clamp diverges: {} vs {}", x, y);
    }
}

#[test]
fn test_setters_ignore_non_finite_values() {
    // NaN / infinity are ignored so a bad message can't poison or silence the
    // filter; the last finite value stays active.
    let mut filter = MoogModule::new(0.4, 0.5);
    let reference = MoogModule::new(0.4, 0.5);

    filter.set_cutoff(f32::NAN);
    filter.set_resonance(f32::INFINITY);
    filter.set_cutoff(f32::NEG_INFINITY);
    filter.set_resonance(f32::NAN);

    let out = filter.process_vec(vec![0.0; BATCH]);
    for sample in out {
        assert!(sample.is_finite(), "non-finite param produced {}", sample);
    }

    // Behaviour must match a module whose parameters were never touched.
    let input = generate_sine_wave(BATCH as i32);
    let a = filter.process_vec(input.clone());

    let mut untouched = reference;
    let b = untouched.process_vec(input);
    for (x, y) in a.iter().zip(b.iter()) {
        assert!(
            (x - y).abs() < 1e-6,
            "non-finite setter changed state: {} vs {}",
            x,
            y
        );
    }
}

#[test]
fn test_repeated_hot_updates_remain_stable() {
    let mut filter = MoogModule::new(0.3, 0.4);
    let mut phase = 0.0_f32;

    for round in 0..64 {
        let cutoff = if round % 2 == 0 { 0.02 } else { 0.9 };
        let resonance = if round % 3 == 0 { 0.1 } else { 0.95 };
        filter.set_cutoff(cutoff);
        filter.set_resonance(resonance);

        let input: Vec<f32> = (0..BATCH)
            .map(|_| {
                phase += 0.05;
                phase.sin()
            })
            .collect();

        let out = filter.process_vec(input);
        for sample in out {
            assert!(sample.is_finite(), "unstable output {} in round {}", sample, round);
            assert!(sample.abs() <= 1.0, "clipped output expected, got {}", sample);
        }
    }
}
