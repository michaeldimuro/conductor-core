import { useState } from 'react';
import { Button, ConfirmButton, ErrorNote, Field, Load, Panel, Status } from '../../components/ui.js';
import { api } from '../../lib/api.js';
import type { VoiceOption, VoiceStatus } from '../../lib/api.js';
import { useAgents, useOrg } from '../../lib/org.js';
import { useAction, useQuery } from '../../lib/query.js';
import { speaker, useSpeaker } from '../../lib/voice.js';

const TTS_LABELS: Record<VoiceStatus['ttsModel'], string> = {
  eleven_flash_v2_5: 'Flash v2.5: fastest, best for live conversation',
  eleven_turbo_v2_5: 'Turbo v2.5: fast, a little richer',
  eleven_multilingual_v2: 'Multilingual v2: most natural, slower',
  eleven_v3: 'v3: expressive (previous generation)',
  eleven_v4: 'v4: most natural and expressive, for voiceovers',
};
const STT_LABELS: Record<VoiceStatus['sttModel'], string> = { scribe_v2: 'Scribe v2 (recommended)', scribe_v1: 'Scribe v1' };

function voiceLabel(v: VoiceOption): string {
  const short = v.name.split(' - ')[0] ?? v.name;
  const accent = v.labels.accent ? `, ${v.labels.accent}` : '';
  return `${short}${accent}${v.category && v.category !== 'premade' ? ` (${v.category})` : ''}`;
}

function VoiceSelect({ value, voices, onChange, label, allowDefault }: { value: string | null; voices: VoiceOption[]; onChange: (v: string | null) => void; label: string; allowDefault?: string }) {
  return (
    <select aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
      {allowDefault ? <option value="">{allowDefault}</option> : null}
      {voices.map((v) => <option key={v.voiceId} value={v.voiceId}>{voiceLabel(v)}</option>)}
    </select>
  );
}

function Preview({ text, agentId }: { text: string; agentId: string }) {
  const s = useSpeaker();
  const mine = s.speaking && s.speaker === agentId;
  return (
    <Button small icon={mine ? 'stop' : 'speaker'} title={mine ? 'Stop' : 'Play a sample'} onClick={() => {
      speaker.unlock();
      speaker.stop();
      if (!mine) void speaker.say(text, agentId);
    }}>{mine ? 'Stop' : 'Play'}</Button>
  );
}

export function VoiceSettings() {
  const { org } = useOrg();
  const status = useQuery('voice', () => api.voiceStatus());
  const ready = status.data?.ready ?? false;
  const voices = useQuery(ready ? 'voice/voices' : null, () => api.listVoices());
  const agents = useAgents(org.id);
  const [key, setKey] = useState('');
  const saveKey = useAction(async () => {
    await api.putSecret(status.data!.secretRef, key.trim());
    setKey('');
  }, { invalidate: ['voice'], success: 'ElevenLabs key saved to the keychain' });
  const removeKey = useAction(() => api.deleteSecret(status.data!.secretRef), { invalidate: ['voice'], success: 'ElevenLabs key removed' });
  const configure = useAction((patch: Parameters<typeof api.configureVoice>[0]) => api.configureVoice(patch), { invalidate: ['voice'], quiet: true });
  const setAgentVoice = useAction((agentId: string, voiceId: string | null) => api.setAgentVoice(org.id, agentId, voiceId), { invalidate: ['voice'], quiet: true });

  return (
    <div className="stack-lg page-narrow">
      <Load q={status} lines={3}>
        {(st) => (
          <>
            <Panel icon="voice" title="ElevenLabs" actions={<Status value={st.ready ? 'active' : 'paused'} label={st.ready ? 'Connected' : 'Not set up'} />}>
              <p className="dim">Talk to agents out loud and hold voice meetings with them. Speech is transcribed and spoken by ElevenLabs through this daemon; the key stays in the keychain as <code>{st.secretRef}</code> and never reaches the browser.</p>
              <form className="row voice-key" onSubmit={(e) => { e.preventDefault(); if (key.trim()) void saveKey.run(); }}>
                <input className="grow mono" type="password" autoComplete="off" spellCheck={false} aria-label="ElevenLabs API key"
                  placeholder={st.ready ? 'Paste a new key to replace the stored one' : 'sk_…'} value={key} onChange={(e) => setKey(e.target.value)} />
                <Button type="submit" variant="primary" icon="key" busy={saveKey.busy} disabled={!key.trim()}>{st.ready ? 'Replace key' : 'Save key'}</Button>
                {st.ready ? <ConfirmButton small icon="remove" label="Remove" title="Remove the ElevenLabs key" confirmLabel="Remove" message="Voice chat and meetings stop working until a key is stored again." onConfirm={() => removeKey.run()} /> : null}
              </form>
              <p className="muted">Create a key at <a href="https://elevenlabs.io/app/settings/api-keys" target="_blank" rel="noreferrer">elevenlabs.io → API keys</a>. It needs text to speech, speech to text and voices (read).</p>
              <ErrorNote error={saveKey.error ?? removeKey.error} />
            </Panel>

            {st.ready ? (
              <Panel icon="tune" title="Speech">
                <div className="form-grid">
                  <Field label="Default voice" hint="Agents without their own voice use this one.">
                    {voices.data ? <VoiceSelect label="Default voice" value={st.defaultVoiceId} voices={voices.data.voices} allowDefault="George (built in)" onChange={(v) => void configure.run({ defaultVoiceId: v })} /> : <select disabled><option>Loading voices…</option></select>}
                  </Field>
                  <Field label="Speech model">
                    <select value={st.ttsModel} onChange={(e) => void configure.run({ ttsModel: e.target.value as VoiceStatus['ttsModel'] })}>
                      {Object.entries(TTS_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </Field>
                  <Field label="Transcription model">
                    <select value={st.sttModel} onChange={(e) => void configure.run({ sttModel: e.target.value as VoiceStatus['sttModel'] })}>
                      {Object.entries(STT_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                    </select>
                  </Field>
                </div>
                <ErrorNote error={voices.error ?? configure.error} retry={voices.reload} />
              </Panel>
            ) : null}

            {st.ready ? (
              <Panel icon="agents" title="Agent voices" flush>
                <Load q={agents} lines={3}>
                  {(list) => (
                    <table className="table">
                      <thead><tr><th>Agent</th><th>Voice</th><th /></tr></thead>
                      <tbody>
                        {list.filter((a) => a.status !== 'terminated').map((a) => (
                          <tr key={a.id}>
                            <td data-label="Agent"><strong>{a.name}</strong><div className="muted">{a.role}</div></td>
                            <td data-label="Voice">
                              {voices.data ? <VoiceSelect label={`${a.name}'s voice`} value={st.agentVoices[a.id] ?? null} voices={voices.data.voices} allowDefault="Default voice" onChange={(v) => void setAgentVoice.run(a.id, v)} /> : null}
                            </td>
                            <td className="num"><Preview agentId={a.id} text={`Hi, I'm ${a.name}${a.role ? `, your ${a.role}` : ''}. This is how I sound.`} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </Load>
                <ErrorNote error={setAgentVoice.error} />
              </Panel>
            ) : null}
          </>
        )}
      </Load>
    </div>
  );
}
