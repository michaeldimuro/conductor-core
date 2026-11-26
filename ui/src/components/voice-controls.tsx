import { useEffect, useRef, useState } from 'react';
import { api, errorText } from '../lib/api.js';
import { toast } from '../lib/toast.js';
import { Mic, micSupported, speaker, useSpeaker, type MicPhase } from '../lib/voice.js';
import { Button } from './ui.js';
import { Icon } from './icons.js';

/**
 * Push-to-talk that ends by itself: tap, speak, pause. The recording is
 * transcribed by the daemon and handed to `onText`. Tap again to finish early.
 */
export function MicButton({ onText, disabled, label = 'Speak', small }: { onText: (text: string) => void; disabled?: boolean; label?: string; small?: boolean }) {
  const mic = useRef<Mic | null>(null);
  const [phase, setPhase] = useState<MicPhase>('off');
  const [busy, setBusy] = useState(false);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  useEffect(() => () => mic.current?.stop(false), []);
  if (!micSupported()) return null;

  const toggle = async () => {
    speaker.unlock();
    if (mic.current?.active) {
      mic.current.finish();
      return;
    }
    speaker.stop();
    mic.current ??= new Mic();
    try {
      await mic.current.start({
        onPhase: setPhase,
        onUtterance: (audio) => {
          setBusy(true);
          api.transcribe(audio)
            .then((r) => {
              if (r.text) onTextRef.current(r.text);
              else toast('Did not catch that. Try again a little closer to the mic.', 'info');
            })
            .catch((e) => toast(errorText(e), 'error'))
            .finally(() => setBusy(false));
        },
      });
    } catch (e) {
      toast(e instanceof DOMException && e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in the browser\'s site settings.' : errorText(e), 'error');
    }
  };

  const live = phase !== 'off';
  return (
    <Button small={small} icon={live ? 'micOff' : 'mic'} variant={live ? 'primary' : 'default'} busy={busy} disabled={disabled}
      className={live ? `mic-live mic-${phase}` : undefined} aria-pressed={live} title={live ? 'Tap to finish' : 'Speak instead of typing; pause when you are done'}
      onClick={() => void toggle()}>
      {busy ? 'Transcribing…' : phase === 'hearing' ? 'Listening…' : live ? 'Speak now' : label}
    </Button>
  );
}

/** Play (or stop) one message in the agent's voice. */
export function SpeakButton({ text, agentId, id }: { text: string; agentId: string; id: string }) {
  const s = useSpeaker();
  const [mine, setMine] = useState(false);
  const playing = mine && s.speaking;
  useEffect(() => {
    if (!s.speaking) setMine(false);
  }, [s.speaking]);
  return (
    <button type="button" className="chat-run link-button" data-message={id} title={playing ? 'Stop' : 'Read aloud'} onClick={() => {
      speaker.unlock();
      speaker.stop();
      if (playing) return;
      setMine(true);
      void speaker.say(text, agentId);
    }}>
      <Icon name={playing ? 'stop' : 'speaker'} size={12} />{playing ? 'Stop' : 'Listen'}
    </button>
  );
}
