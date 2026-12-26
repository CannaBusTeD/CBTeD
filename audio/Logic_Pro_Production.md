# Logic Pro production rules

Use this procedure when the creator sends an approved song or a named, verified Suno Studio project to Logic Pro. Review [Recording and mixing reference](Recording_Mixing_Reference.md) for tool choices and starting values. The creator decides which take, arrangement and master may go forward.

## 1. Open the exact project and preserve the source

- Resolve the approved source by project, take and asset IDs. A title can name more than one take.
- Use Suno Studio’s Multitrack export for the original mix reference and individual WAVs. For existing stems, use the stem group's MIDI download. Read any new extraction or transcription charge before submitting it. Use the approved provider and reuse real existing exports.
- Keep the original files and tempo data. Check all stems start together, the WAVs are complete, and each MIDI file contains usable notes or has an explicit missing-source status.
- Save a new, named Logic project package at the approved private destination. Include the imported media in the package so it opens on its own. Update the existing project when the creator requests an edit to it.

## 2. Set up the WAV mix

- Put the WAV section above the MIDI section. Start the aligned WAVs at the same measured position. Keep a separate muted stereo reference, named **Full Song Reference**.
- Give each supplied stem its own clearly named dry audio track. Place its dedicated FX return directly below it. Use a unique bus from that dry channel to that auxiliary. Use a Post Pan send, with its signal taken after the dry inserts. Set reverb and delay on the aux to wet-only. Keep the direct dry signal on its own fader so changing the dry insert affects what the return receives.
- Inspect the waveform and listen for any shared end click. Trim the affected dry regions just before the measured click and add a smooth, non-destructive fade. Preserve the final intentional note or breath. Leave the project and bounce range long enough for the real return to decay. Never fade the Stereo Out at the dry edit point.
- Set every stem’s balance, tonal placement and useful processing individually. Establish lead vocal and drums in context first, then place the bass, other vocals and all remaining parts. Use level-matched bypass checks, listen in mono for phase problems, and check the quiet and loud sections. Keep each dry track clear of the reverbs and delays that belong on its return.
- Save a recallable WAV mix before starting MIDI work.

## 3. Audition MIDI and embellish

- Mute the WAV section, including its FX returns, for the MIDI audition. Keep the WAV mix available without having to recreate it. Select appropriate software instruments for the MIDI tracks; vocals and FX transcriptions may be useful as pitch or rhythm cues.
- Preserve the source timing and tempo map. Check note starts, durations, voicing, drums and articulations against the corresponding stem by ear. Fix false notes and doubled triggers where present. Make edits in Logic or in a new MIDI derivative and keep the exports. A transcription can approximate the performance. It cannot carry the original voice, timbre or ambience.
- Use a separate named software-instrument lane for each proposed addition. Write a musical part only where it serves the arrangement. Start with a small counterline, a response to an existing phrase, or a transition. Avoid covering the lead, flattening dynamics, layering two bass parts blindly, or adding notes just to fill a gap.
- Return to the approved WAV balance and blend selected MIDI layers in context. Leave layers muted when they are optional or when the creator wants to choose them. Preserve a muted source reference throughout.

## 4. Master and verify the handoff

- Check headroom and gain reduction on the stereo mix. Place the final true-peak limiter last. Start with a conservative ceiling around −1 dBTP for a streaming review copy and choose loudness for the material and destination. Verify the real bounce. Keep mix and master revisions distinct and avoid normalisation after limiting.
- Listen to the intro, a full vocal-and-drums section, the busiest passage and the end. Verify the original click is gone and the wet tail is present in the bounced audio. Document what was measured and what was auditioned.
- Return the editable Logic package and, when requested, an auditionable stereo bounce. Record the package location, exact source and revision, sample rate, track and return count, reference and MIDI mute states, any additions, the bounce range and available loudness/peak measurements. Keep release and publishing under the creator's existing approval.
- If a private Logic session, asset permission or plug-in is unavailable, record the missing dependency and resume at that stage. A manual, owner-controlled Logic edit remains valid when live automation is unavailable.

## 5. Required Mac-to-iPad roundtrip preflight

The creator finishes and auditions Logic mixes on iPad after mixing on Mac. Treat cross-device compatibility as a delivery requirement, not an optional export setting. A full Sound Library installation is not proof of plug-in compatibility.

- Before mixing, establish the installed Logic versions and target iPad capabilities; consult Apple's [iPad instrument list](https://support.apple.com/guide/logicpro-ipad/lpip8542e976/ipados), [iPad plug-in documentation](https://support.apple.com/en-gb/101825) and [Mac/iPad roundtrip guidance](https://support.apple.com/en-gb/101624). Use compatible stock instruments and effects, including the exact patches, samples, articulations, MIDI effects, inserts, auxiliary returns and master processing. Prefer Vintage Electric Piano (Rhodes), Alchemy, Retro Synth, Sampler, Quick Sampler and Drum Machine Designer as appropriate; use Studio Bass, Studio Piano, Studio Strings or Studio Horns only when supported by both installed versions. Confirm required sample content is present or contained in the package. Do not assume all Mac stock plug-ins, presets or third-party Audio Units are editable or playable on iPad.
- Keep WAVs and their corresponding MIDI regions at the same measured project origin, with the original tempo map preserved. Mute voice transcriptions and optional unsuitable MIDI layers; never replace the original vocal with instrument notes. Keep every original source and the editable MIDI.
- Where an essential instrument, effect, plug-in version or routing cannot be verified on iPad, substitute a suitable compatible instrument or effect only if the creator's sound and arrangement are preserved. Otherwise use Bounce in Place or a verified audio render of that track or return, including its intended effects and decay. Retain the editable original MIDI, original dry audio and original processing in the Mac revision; provide a named, muted or disabled source in the portable copy only when it does not prevent opening. Avoid double playback of bounced and source tracks. Do not flatten the entire editable mix unnecessarily.
- Save a new, self-contained Logic project package to the approved iCloud Drive location. Copy/consolidate all recorded and imported WAVs, used sampler audio and required project assets into the package. Preserve the original project; never rely on external sample paths or an incomplete sync. Verify the package and asset readback after saving. Ensure a stereo project and a sample rate supported by both installed Logic versions.
- Before handing back, reopen the saved package and verify each audible stem, active MIDI instrument, effect return, routing, mute state, start alignment, and ending tail. If the iPad is available, open the same synced project there and audition representative sections, checking for missing assets, unsupported plug-in alerts and correct playback. Record the versions, compatible instruments/effects, any rendered substitutes, package location, verification results and any unresolved limitations. Mac-only inspection is not iPad playback verification: explicitly mark the iPad acceptance check pending if the actual device is unavailable.
