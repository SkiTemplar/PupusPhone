import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventually, startTestBridge, VoiceClient, type TestBridge } from './ws-helpers.ts';

let tb: TestBridge;
let phone: VoiceClient;

async function connectReady(): Promise<VoiceClient> {
  const client = await VoiceClient.connect(tb.bridge.port);
  client.send({ type: 'hello', client: 'android', version: '0.1.0' });
  await client.waitFor((f) => f.type === 'ready');
  return client;
}

const spawns = (count = 1): Promise<string[]> =>
  eventually(() => tb.readFile('spawns.log').trim().split('\n'), (lines) => lines.length >= count);

beforeEach(async () => {
  tb = await startTestBridge();
  phone = await connectReady();
});

afterEach(async () => {
  phone.close();
  await tb.bridge.close();
});

describe('connection', () => {
  it('rejects a wrong token with 401 and an unknown path with 404', async () => {
    await expect(VoiceClient.connect(tb.bridge.port, 'wrong-token')).rejects.toThrow('HTTP 401');
    await expect(VoiceClient.connect(tb.bridge.port, undefined, '/other')).rejects.toThrow('HTTP 404');
  });

  it('answers hello with ready and the configured model', () => {
    expect(phone.frames[0]).toEqual({ type: 'ready', model: 'claude-sonnet-5-5' });
  });

  it('reports invalid frames without dropping the connection', async () => {
    phone.send('not json');
    phone.send({ type: 'utterance', id: '', text: 'x' });
    await phone.waitFor((f) => f.type === 'error' && f.message.includes('utterance.id'));
    expect(phone.frames.filter((f) => f.type === 'error')).toHaveLength(2);
  });
});

describe('turns', () => {
  it('streams the answer as say frames, drops narration before a tool call, then done', async () => {
    phone.send({ type: 'utterance', id: 'u1', text: 'pon música' });
    await phone.waitDone('u1');
    expect(phone.framesFor('u1').map((f) => f.type)).toEqual(['status', 'say', 'say', 'say', 'done']);
    const spoken = phone.framesFor('u1').flatMap((f) => (f.type === 'say' ? [f.text] : []));
    expect(spoken).toEqual([
      'Listo.',
      'Suena la lista del Sr. Pérez, la número 3.5 de tus favoritas.',
      '¿Quieres que suba el volumen?',
    ]);
    expect(phone.framesFor('u1')[0]).toEqual({ type: 'status', id: 'u1', text: 'Abriendo Spotify…' });
    expect(tb.readFile('utterances.log')).toBe('pon música\n');
  });

  it('marks a normal spoken turn as not silent', async () => {
    phone.send({ type: 'utterance', id: 'u1', text: 'pon música' });
    await phone.waitDone('u1');
    expect(phone.framesFor('u1').at(-1)).not.toHaveProperty('silent');
  });

  it('does not speak the [ok] marker and ends the turn with done silent', async () => {
    phone.send({ type: 'utterance', id: 'u1', text: 'siguiente canción' });
    await phone.waitDone('u1');
    const frames = phone.framesFor('u1');
    expect(frames.map((f) => f.type)).toEqual(['status', 'done']);
    expect(frames.at(-1)).toMatchObject({ type: 'done', id: 'u1', silent: true });
  });

  it('launches claude isolated from the user configuration', async () => {
    const args = await eventually(() => JSON.parse(tb.readFile('args.json')) as string[]);
    const value = (flag: string): string | undefined => args[args.indexOf(flag) + 1];
    expect(args).toEqual(expect.arrayContaining(['-p', '--verbose', '--include-partial-messages', '--strict-mcp-config', '--disable-slash-commands']));
    expect(value('--input-format')).toBe('stream-json');
    expect(value('--output-format')).toBe('stream-json');
    expect(value('--setting-sources')).toBe('');
    expect(value('--tools')).toBe('');
    expect(value('--allowedTools')).toBe('mcp__phone');
    expect(value('--permission-mode')).toBe('dontAsk');
    expect(value('--model')).toBe('claude-sonnet-5-5');
    expect(value('--system-prompt')).toContain('manos libres');
    const mcp = JSON.parse(readFileSync(value('--mcp-config') ?? '', 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['phone']);
    expect(mcp.mcpServers.phone.env).toMatchObject({ PUPUS_PHONE_URL: 'http://127.0.0.1:9', PUPUS_PHONE_TOKEN: 'phone-token' });
    const envKeys = JSON.parse(tb.readFile('env.json')) as string[];
    expect(envKeys).not.toContain('PUPUS_CANARY_SECRET');
    expect(envKeys).not.toContain('CLAUDE_PLUGIN_ROOT');
  });

  it('turns an error result into error + done', async () => {
    phone.send({ type: 'utterance', id: 'u2', text: 'esto falla' });
    await phone.waitDone('u2');
    expect(phone.framesFor('u2').map((f) => f.type)).toEqual(['error', 'done']);
  });

  it('says that the login was lost and restarts claude so a new login is picked up', async () => {
    const mark = phone.frames.length;
    phone.send({ type: 'utterance', id: 'auth', text: 'sesión caducada' });
    await phone.waitDone('auth');
    const frames = phone.framesFor('auth');
    expect(frames.map((f) => f.type)).toEqual(['error', 'done']);
    expect(frames[0]).toMatchObject({ message: expect.stringContaining('Iniciar sesión en Claude') });
    await phone.waitFor((f) => f.type === 'ready', 5000, mark);
    phone.send({ type: 'utterance', id: 'after-auth', text: 'abre maps' });
    await phone.waitDone('after-auth');
    expect(phone.framesFor('after-auth').some((f) => f.type === 'say')).toBe(true);
  });

  it('answers an empty utterance with done immediately', async () => {
    phone.send({ type: 'utterance', id: 'e', text: '   ' });
    expect(await phone.waitDone('e')).toEqual({ type: 'done', id: 'e', durationMs: 0 });
  });
});

describe('interruption', () => {
  it('cancel interrupts the running turn via control request and keeps the process', async () => {
    phone.send({ type: 'utterance', id: 'slow', text: 'cuéntame algo lento' });
    await phone.waitFor((f) => f.type === 'say' && f.id === 'slow');
    phone.send({ type: 'cancel', id: 'slow' });
    await phone.waitDone('slow');
    const saysAfterDone = phone.frames.length;
    phone.send({ type: 'utterance', id: 'next', text: 'pon música' });
    await phone.waitDone('next');
    expect(phone.frames.slice(saysAfterDone).every((f) => !('id' in f) || f.id === 'next')).toBe(true);
    expect(await spawns()).toEqual(['new']);
  });

  it('a new utterance mid-turn interrupts the old one and then runs', async () => {
    phone.send({ type: 'utterance', id: 'a', text: 'algo lento' });
    await phone.waitFor((f) => f.type === 'say' && f.id === 'a');
    phone.send({ type: 'utterance', id: 'b', text: 'pon música' });
    await phone.waitDone('b');
    const order = phone.frames.filter((f) => f.type === 'done').map((f) => (f.type === 'done' ? f.id : ''));
    expect(order).toEqual(['a', 'b']);
    expect(phone.framesFor('b').filter((f) => f.type === 'say')).toHaveLength(3);
  });

  it('kills and resumes the session when the interrupt does not land', async () => {
    phone.send({ type: 'utterance', id: 'deaf', text: 'modo sordo' });
    await phone.waitFor((f) => f.type === 'say' && f.id === 'deaf');
    phone.send({ type: 'cancel', id: 'deaf' });
    await phone.waitDone('deaf');
    await phone.waitFor((f) => f.type === 'ready', 5000, phone.after('deaf'));
    expect((await spawns(2))[1]).toMatch(/^resume fake-\d+$/);
    phone.send({ type: 'utterance', id: 'after', text: 'pon música' });
    await phone.waitDone('after');
  });
});

describe('memory', () => {
  const promptOf = (): string => {
    const args = JSON.parse(tb.readFile('args.json')) as string[];
    return args[args.indexOf('--system-prompt') + 1] ?? '';
  };

  it('passes the memory file to the MCP server and lists no facts on a fresh memory', async () => {
    await spawns(1);
    const mcp = JSON.parse(tb.readFile('mcp-config.json'));
    expect(mcp.mcpServers.phone.env.PUPUS_MEMORY_FILE).toBe(join(tb.workdir, 'memory.json'));
    expect(promptOf()).toContain('Recuerdos guardados: ninguno');
  });

  it('a respawn injects the profile and the facts saved meanwhile', async () => {
    await spawns(1);
    writeFileSync(join(tb.workdir, 'profile.md'), '- Se llama Rodrigo');
    writeFileSync(
      join(tb.workdir, 'memory.json'),
      JSON.stringify({ version: 1, entries: [{ id: 7, text: 'Su padre está guardado como Papá', createdAt: '2026-11-13T10:00:00Z' }] }),
    );
    const mark = phone.frames.length;
    phone.send({ type: 'reset' });
    await phone.waitFor((f) => f.type === 'ready', 5000, mark);
    const prompt = await eventually(promptOf, (p) => p.includes('7: '));
    expect(prompt).toContain('manos libres');
    expect(prompt).toContain('- Se llama Rodrigo');
    expect(prompt).toContain('7: Su padre está guardado como Papá');
  });

  it('a corrupt memory file is left out without stopping the assistant', async () => {
    await spawns(1);
    writeFileSync(join(tb.workdir, 'memory.json'), '{ broken');
    const mark = phone.frames.length;
    phone.send({ type: 'reset' });
    await phone.waitFor((f) => f.type === 'ready', 5000, mark);
    await spawns(2);
    const prompt = await eventually(promptOf, (p) => p.includes('Memoria'));
    expect(prompt).toContain('Recuerdos guardados: ninguno');
    phone.send({ type: 'utterance', id: 'after', text: 'pon música' });
    await phone.waitDone('after');
  });
});

describe('lifecycle', () => {
  it('reports a crash, respawns with --resume and serves the next turn', async () => {
    phone.send({ type: 'utterance', id: 'boom', text: 'crash' });
    await phone.waitDone('boom');
    expect(phone.framesFor('boom').some((f) => f.type === 'error')).toBe(true);
    phone.send({ type: 'utterance', id: 'later', text: 'pon música' });
    await phone.waitDone('later');
    expect(await spawns(2)).toHaveLength(2);
    expect((await spawns(2))[1]).toMatch(/^resume /);
  });

  it('reset starts a fresh process without resume and announces ready', async () => {
    phone.send({ type: 'utterance', id: 'r1', text: 'pon música' });
    await phone.waitDone('r1');
    const mark = phone.frames.length;
    phone.send({ type: 'reset' });
    await phone.waitFor((f) => f.type === 'ready', 5000, mark);
    expect(await spawns(2)).toEqual(['new', 'new']);
  });

  it('rewrites the MCP config before each spawn when it was wiped while running', async () => {
    // Termux clears $TMPDIR when its service stops. Only the file is removed here: Windows does
    // not let the test delete a directory that is the cwd of the running fake claude.
    await spawns(1);
    rmSync(join(tb.workdir, 'mcp-config.json'));
    const mark = phone.frames.length;
    phone.send({ type: 'reset' });
    await phone.waitFor((f) => f.type === 'ready', 5000, mark);
    expect(JSON.parse(tb.readFile('mcp-config.json'))).toHaveProperty('mcpServers');
  });

  it('a newer connection replaces the older one', async () => {
    const second = await connectReady();
    second.send({ type: 'utterance', id: 'n', text: 'pon música' });
    await second.waitDone('n');
    expect(phone.framesFor('n')).toHaveLength(0);
    second.close();
  });
});
