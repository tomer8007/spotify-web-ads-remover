const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

function replacementFixture() {
    const requests = [];
    let response = {};
    const context = vm.createContext({
        console: { log() {}, error() {} }, structuredClone,
        MutationObserver: class { observe() {} }, CustomEvent: class {},
        document: { documentElement: {}, dispatchEvent() {} }, setTimeout() {},
        wsHook: {}, window: { fetch: async (url, init) => {
            requests.push({ url, body: JSON.parse(init.body) });
            return new Response(JSON.stringify(response));
        } }
    });
    const injected = path.join(__dirname, '..', 'injected');
    vm.runInContext(fs.readFileSync(path.join(injected, 'utils.js'), 'utf8'), context);
    vm.runInContext(fs.readFileSync(path.join(injected, 'ads_removal.js'), 'utf8'), context);
    const client = { state_machine_id: 'old-machine',
        state_id: '_future_+music-machine+music-state', paused: false };
    const server = { state_machine_id: 'music-machine', state_id: 'music-state', paused: false };
    const command = previous => ({ type: 'replace_state', prev_state_ref: { ...previous },
        state_ref: { state_index: 2, paused: false }, state_machine: {
            state_machine_id: 'replacement',
            tracks: [{ metadata: { uri: 'spotify:track:next', name: 'Next song' } }],
            states: [0, 1, 2].map(index => ({ state_id: `next-${index}`, track: 0,
                transitions: { advance: null }, restrictions: {}, disallow_seeking: false }))
        } });
    const fetchState = async (ref, source, update = {}) => {
        response = update;
        const result = await context.window.fetch('https://spclient.wg.spotify.com/track-playback/v1/devices/test/state', { method: 'PUT', headers: {},
            body: JSON.stringify({ state_ref: ref, debug_source: source, rejected_state_refs: [] }) });
        return result.json();
    };
    const socketCommand = async (previous, payload = command(previous)) => {
        const event = { data: JSON.stringify({ payloads: [payload] }) };
        return JSON.parse((await context.wsHook.after(event)).data).payloads[0];
    };
    // Spotify's _isCurrentStateRef compares all three fields without alias normalization.
    const acceptedBySDK = (previous, current = client) =>
        previous.state_machine_id === current.state_machine_id &&
        previous.state_id === current.state_id && previous.paused === current.paused;
    return { requests, client, server, command, fetchState, socketCommand, acceptedBySDK, getStates: context.getStates };
}

async function advanceMusic(f, client, source, machine, stateID) {
    const next = f.command(client).state_machine;
    next.state_machine_id = machine;
    next.states[2].state_id = stateID;
    const update = await f.fetchState(client, source, {
        state_machine: next, updated_state_ref: { state_index: 2, paused: false }
    });
    return { state_machine_id: update.state_machine.state_machine_id,
        state_id: update.state_machine.states[2].state_id, paused: false };
}

test('Pause after two updates still matches the player and keeps the track position', async () => {
    const f = replacementFixture();
    const started = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    const current = await advanceMusic(f, started, 'played_threshold_reached', 'threshold', 'active');
    const previous = { state_machine_id: 'threshold', state_id: 'active', paused: false };
    const pause = f.command(previous);
    pause.state_ref.paused = true;
    pause.state_machine.states[2].initial_playback_position = 191000;
    const received = await f.socketCommand(previous, pause);
    assert.ok(f.acceptedBySDK(received.prev_state_ref, current), 'SDK must accept the Pause predecessor');
    assert.equal(received.state_ref.paused, true);
    assert.deepEqual(received.state_machine, pause.state_machine);
    assert.equal(f.requests.length, 2);
});

test('outgoing reports follow the refreshed server state even when paused', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    await f.fetchState({ ...current, paused: true }, 'pause');
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'started', state_id: 'playing', paused: true });
    await f.fetchState(f.client, 'track_data_finalized');
    assert.deepEqual(f.requests.at(-1).body.state_ref, f.server);
});

test('a late finalization cannot replace the active Pause predecessor', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    const previous = { state_machine_id: 'started', state_id: 'playing', paused: false };
    await advanceMusic(f, { ...f.client, state_id: '_future_+ended+old' }, 'track_data_finalized', 'started', 'playing');
    assert.ok(f.acceptedBySDK((await f.socketCommand(previous)).prev_state_ref, current));
    const paused = { ...previous, paused: true };
    assert.deepEqual((await f.socketCommand(paused)).prev_state_ref, paused);
});

test('internal state lookup follows the updated machine without changing another track', async () => {
    const f = replacementFixture();
    const current = await advanceMusic(f, f.client, 'started_playing', 'started', 'playing');
    await f.getStates(current.state_machine_id, current.state_id);
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'started', state_id: 'playing', paused: false });
    await f.getStates(current.state_machine_id, '_future_+another+other');
    assert.deepEqual(f.requests.at(-1).body.state_ref,
        { state_machine_id: 'another', state_id: 'other', paused: false });
});
