(() => {
    "use strict";

    const storageKey = "sumshift.sound.v1";
    const toggle = document.getElementById("sound-toggle");
    const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    const volume = 0.12;
    const gap = 0.025;
    const cueSounds = {
        merge: { wave: "sine", notes: [[0, 530, 690, 0.07]] },
        goal: { wave: "triangle", notes: [
            [0, 523.25, 523.25, 0.085],
            [0.075, 659.25, 659.25, 0.085],
            [0.15, 783.99, 783.99, 0.085],
            [0.225, 1046.5, 1046.5, 0.15],
        ] },
        gameOver: { wave: "sine", notes: [
            [0, 392, 392, 0.11],
            [0.095, 329.63, 329.63, 0.115],
            [0.195, 261.63, 261.63, 0.17],
        ] },
    };

    let enabled = savedPreference();
    let context;
    let output;
    let resumeAttempt;
    let nextStart = 0;
    let muteGeneration = 0;
    const activeNotes = new Set();

    function savedPreference() {
        try {
            return localStorage.getItem(storageKey) !== "false";
        } catch {
            return true;
        }
    }

    function setEnabled(next) {
        if (toggle) toggle.checked = next;
        if (enabled === next) return;
        enabled = next;
        if (!enabled) {
            muteGeneration += 1;
            nextStart = 0;
            // Disconnect scheduled notes as well, so unmuting never replays them.
            for (const oscillator of activeNotes) {
                oscillator.disconnect();
                try { oscillator.stop(); } catch { /* The note already ended. */ }
            }
            activeNotes.clear();
        }
        if (context && context.state !== "closed") {
            output.gain.setValueAtTime(enabled ? volume : 0, context.currentTime);
        }
    }

    // Called from the player's input handler, even for a valid move without a cue.
    // The browser may require that gesture before it allows later playback.
    function unlock() {
        if (!enabled || !AudioContextClass) return;
        try {
            if (!context || context.state === "closed") {
                const nextContext = new AudioContextClass();
                const nextOutput = nextContext.createGain();
                nextOutput.gain.value = volume;
                nextOutput.connect(nextContext.destination);
                context = nextContext;
                output = nextOutput;
                nextStart = 0;
                resumeAttempt = undefined;
            }
            if (context.state !== "running") {
                resumeAttempt = Promise.resolve(context.resume()).catch(() => {});
            }
        } catch {
            // A blocked or unavailable audio device does not affect play.
        }
    }

    function scheduleNote(audio, wave, start, frequency, endFrequency, duration) {
        const oscillator = audio.createOscillator();
        const envelope = audio.createGain();
        const end = start + duration;
        oscillator.type = wave;
        oscillator.frequency.setValueAtTime(frequency, start);
        oscillator.frequency.linearRampToValueAtTime(endFrequency, end);
        envelope.gain.setValueAtTime(0, start);
        envelope.gain.linearRampToValueAtTime(0.48, start + 0.008);
        envelope.gain.exponentialRampToValueAtTime(0.001, end);
        oscillator.connect(envelope);
        envelope.connect(output);
        oscillator.onended = () => {
            activeNotes.delete(oscillator);
            oscillator.disconnect();
            envelope.disconnect();
        };
        oscillator.start(start);
        activeNotes.add(oscillator);
        oscillator.stop(end + 0.004);
    }

    function play(names) {
        if (!enabled || !context || !names.length) return;
        const audio = context;
        const generation = muteGeneration;
        const requestedAt = Date.now();
        const schedule = () => {
            if (!enabled || muteGeneration !== generation || context !== audio || audio.state !== "running" ||
                Date.now() - requestedAt > 400) return;
            try {
                let start = Math.max(audio.currentTime + 0.01, nextStart);
                for (const name of names) {
                    if (!Object.hasOwn(cueSounds, name)) continue;
                    const { wave, notes } = cueSounds[name];
                    for (const [offset, frequency, endFrequency, duration] of notes) {
                        scheduleNote(audio, wave, start + offset, frequency, endFrequency, duration);
                    }
                    const [lastOffset, , , lastDuration] = notes.at(-1);
                    start += lastOffset + lastDuration + gap;
                }
                nextStart = start;
            } catch {
                // The device can become unavailable while a cue is scheduled.
            }
        };
        if (audio.state === "running") schedule();
        else resumeAttempt?.then(schedule);
    }

    if (toggle) {
        toggle.checked = enabled;
        toggle.addEventListener("change", () => {
            setEnabled(toggle.checked);
            try {
                localStorage.setItem(storageKey, String(enabled));
            } catch {
                // The choice still applies on this page when storage is blocked.
            }
        });
    }
    window.addEventListener("storage", event => {
        if (event.key === storageKey || event.key === null) setEnabled(savedPreference());
    });

    globalThis.SumshiftSounds = Object.freeze({ unlock, play });
})();
