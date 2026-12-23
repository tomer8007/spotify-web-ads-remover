var currentTracks = [];
var removedAdsList = [];
var tamperedStatesMap = {};
var deviceId = "";

var totalAdsRemoved = 0;

var originalFetch = window.fetch;
var isFetchInterceptionWorking = false;
var isWebScoketInterceptionWorking = false;
var isSimulatingStateChnage = false;
var didShowMultiDeviceWarning = false;
var didShowInterceptionWarning = false;
var didCheckForInterception = false;


var accessToken = "";
var clientToken = "";
var authorizationHeader = "";

startObserving();

document.dispatchEvent(new CustomEvent('updateCounter', {detail: 0}));

var statesManipuationQueue = new PromiseQueue();
var lastRequestedStateRef = {};
var lastReceivedStateMachine = {};

// The player keeps the _future_ ID after a skip. Spotify can return a new
// machine and state for the same song while that ID still points to the first one.
var updatedFutureStates = new Map();

//
// Hook the fetch() function.
//
window.fetch = function(url, init)
{
    var url = typeof(url) == 'string' ? url : url.toString();

    if (url != undefined && url.includes("/state"))
    {
        if (init.headers["authorization"])
            authorizationHeader = init.headers["authorization"];
        if (init.headers["client-token"])
            clientToken = init.headers["client-token"];

        var request = JSON.parse(init.body);

        if (url.includes("state_conflict"))
        {
            // This happens when trying to replace a state, in the following Spotify flow:
            // if (!this._isCurrentStateRef(t.prev_state_ref))
            //  this._rejectState(y);
            debugger;
        }

        var requestedStateRef = structuredClone(request["state_ref"]);
        if (requestedStateRef == null || requestedStateRef["state_id"] == null)
        {
            // Some /state updates (e.g. video_visibility_changed) carry no
            // state reference. Pass them through untouched instead of
            // throwing on requestedStateRef["state_id"] below.
            return originalFetch.call(window, url, init);
        }
        if (request.debug_source != "track_data_finalized")
            lastRequestedStateRef = structuredClone(requestedStateRef);

        if (requestedStateRef["state_id"].includes("future_"))
        {
            console.log("SpotiAds: Changing Spotify's states request to reflect future state machine");

            var futureState = resolveFutureState(requestedStateRef.state_machine_id, requestedStateRef.state_id);
            request.state_ref.state_id = futureState.state_id;
            request.state_ref.state_machine_id = futureState.state_machine_id;

            init.body = JSON.stringify(request);
        }

        var promise = async function(fetchArguments) {

        return originalFetch.call(window, fetchArguments.url, fetchArguments.init).then(function(response)
        {
            // TODO: what do we do  on 429 here?
            var modifiedResponse = onStatesFetchResponseReceived(url, init, response, requestedStateRef);
            return modifiedResponse;
        });

        };

        return statesManipuationQueue.enqueue(promise, {url: url, init: init});
    }
    else if (url != undefined && url.endsWith("/devices"))
    {
        var request = JSON.parse(init.body);
        deviceId = request.device.device_id;
    }
    else if (url.includes("get_access_token"))
    {
        return originalFetch.call(window, url, init).then(function(response)
        {
            onAccessTokenResponseIntercepted(response);
            return response;
        });
    }
    else if (url.includes("connect-state"))
    {
        var promise = async function(fetchArguments) {

        var request = JSON.parse(init.body);
        if (request["command"] != null)
        {
            console.log("SpotiAds: We see connect-state with endpoint: " + request["command"]["endpoint"]);
        }
        else if (request["member_type"] != null)
        {
            console.log("SpotiAds: We see connect-state with member_type: " + request["member_type"]);
        }
        return originalFetch.call(window, fetchArguments.url, fetchArguments.init);
        
        }
        return statesManipuationQueue.enqueue(promise, {url: url, init: init});

    }
    else if (url.includes("/license"))
    {
        // DRM license request. 
        return originalFetch.call(window, url, init).then(function(response)
        {
            if (response.status == 429)
            {
                onTooManyRequestsError();
            }
            return response;
        });
    }

    // Make the original request.
    var fetchResult = originalFetch.call(window, url, init);
    return fetchResult;
};

async function onAccessTokenResponseIntercepted(accessTokenResponse)
{
    var resultJson = await accessTokenResponse.json();

    console.log("SpotiAds: access token received.");

    if (accessTokenResponse.status != 200)
    {
        console.error("SpotiAds: Could not refresh access token. error:");
        console.error(resultJson);
        throw "Can't refresh access token";
    }
    accessToken = resultJson["accessToken"];
}

//
// Hook the WebSocket channel.
//
wsHook.after = function(messageEvent, url) 
{
    var promise = async function(messageEvent) {

    try
    {
        
        var data = JSON.parse(messageEvent.data);
        //console.log("SpotiAds: we see websocket payload: " + data.toString());
        if (data.payloads == undefined) {return messageEvent;}

        for (var i = 0; i < data.payloads.length; i++)
        {
            var payload = data.payloads[i];
            if (payload.type == "replace_state")
            {
                var stateMachine = payload["state_machine"];
                var stateRef = payload["state_ref"];
                //var prevStateRef = payload["prev_state_ref"];
                //if (prevStateMachineId)
                //   var prevStateMachineId = prevStateRef["state_machine_id"];

                if (stateRef != null) 
                {
                    var currentStateIndex = stateRef["state_index"];

                    //console.log("SpotiAds: Received state machine over WebSocket, manipulating it");

                    // TODO: it's possible that payload["prev_state_ref"] will be different that the current state machine, states will be rejected,
                    //       which will cause Spotify to request /state_conflict. see _rejectState(). Is it our fault?

                    if (payload.prev_state_ref && lastRequestedStateRef.state_id &&
                        payload.prev_state_ref.state_id != lastRequestedStateRef.state_id && matchesPreviousState(payload.prev_state_ref))
                    {
                        debugger;
                        // Satisfy Spotify's flow in _replaceState (to not get state reject):
                        // if (!this._isCurrentStateRef(t.prev_state_ref))
                        console.log("SpotiAds: Changing prev_state_ref from " + payload["prev_state_ref"]["state_id"] + " to " + lastRequestedStateRef["state_id"] + " (websocket)");
                        payload["prev_state_ref"]["state_id"] = lastRequestedStateRef["state_id"];
                        payload["prev_state_ref"]["state_machine_id"] = lastReceivedStateMachine["state_machine_id"];
                    }

                    payload["state_machine"] = await manipulateStateMachine(stateMachine, currentStateIndex, true, "web_socket_replace_state");
                    data.payloads[i] = payload;

                    isWebScoketInterceptionWorking = true;
                }

                if (isSimulatingStateChnage) 
                {
                    // Block this notification from reaching the client, to prevent song change.
                    return new MessageEvent(messageEvent.type, {data: "{}"});
                }
            }
            else if (payload.cluster != undefined)
            {
                // _onClusterMessage ?
                if (payload.update_reason == "DEVICE_STATE_CHANGED")
                {
                    if (deviceId != payload.cluster.active_device_id)
                    {
                        // TODO: Find a way to really detect when another device is playing
                        // instead of having false positives

                        // showMultiDeviceWarning();
                    }

                    if (payload.cluster.player_state.track.provider == "ads/inject_tracks")
                    {
                        console.log("SpotiAds: Spotify tring to inject ads? advertiser: " + payload.cluster.player_state.track.metadata.advertiser);
                        //payload.cluster.player_state.restrictions = {};
                        payload.cluster.player_state.track = null;
                        data.payloads[i] = payload;
                        data.payloads[i] = null; // do we want to nullify the state?
                    }
                }
            }
        }

        messageEvent.data = JSON.stringify(data);

        return messageEvent;
    }
    catch(exception)
    {
        console.log(exception);
        return messageEvent;
    }

    };

    return statesManipuationQueue.enqueue(promise, messageEvent);
}

function onStatesFetchResponseReceived(url, init, responseBody, requestedStateRef)
{
    var requestBody = init.body;
    var request = JSON.parse(requestBody);

    // Clone before consuming: the player may read the body via text()
    // rather than json(). Consuming the original body here would leave
    // nothing for the player to read, so it would never adopt the
    // updated state reference from the response.
    var originalTextPromise = responseBody.clone().text();
    var originalJsonPromise = originalTextPromise.then(function(text) { return text ? JSON.parse(text) : null; });
    responseBody.json = function(request)
    {
        var promise = async function() {
        
        return originalJsonPromise.then(async function(data)
        {
            var stateMachine = data["state_machine"];           
            var updatedStateRef = data["updated_state_ref"];    

            var commands = data["commands"];
            if (commands == null)
            {
                // for regular /state update request
                // _updateState, _handleStateUpdateResponse

                if (stateMachine == undefined || updatedStateRef == null) return data;

                var currentStateIndex = updatedStateRef["state_index"];
                var debug_source = request["debug_source"];
    
                // The player keeps the _future_ alias, but Spotify expects the latest server IDs on Pause.
                // Capture them before manipulateStateMachine restores the alias.
                var machineId = stateMachine.state_machine_id;
                var currentState = stateMachine.states[currentStateIndex];
                var stateId = currentState.state_id;
                // A late track_data_finalized can still refer to the previous song.
                var shouldCacheFutureState = debug_source != "track_data_finalized" &&
                    requestedStateRef?.state_id?.startsWith("_future_+") &&
                    stateMachine.tracks[currentState.track]?.metadata?.uri?.startsWith("spotify:track:");

                data["state_machine"] = await manipulateStateMachine(stateMachine, currentStateIndex, false, debug_source, requestedStateRef);

                // If ad removal switched machines, the captured IDs no longer apply.
                if (shouldCacheFutureState && data.state_machine.state_machine_id === machineId)
                {
                    var key = futureStateKey(machineId, requestedStateRef.state_id);
                    updatedFutureStates.delete(key);
                    updatedFutureStates.set(key, {state_machine_id: machineId, state_id: stateId,
                        paused: updatedStateRef.paused ?? requestedStateRef.paused});
                    if (updatedFutureStates.size > 64)
                        updatedFutureStates.delete(updatedFutureStates.keys().next().value);
                }

                // if (debug_source == "modify_current_state")
                // {
                //     // HACKKKKKKKKKKKKK
                //     debugger;
                //     console.log("SpotiAds: Dropping modify_current_state states update response to prevent races between state machine updating.");
                //     //data["state_machine"]["state_machine_id"] = "hrepsh";
                //     return data;
                // }
    
                isFetchInterceptionWorking = true;
            }
            else
            {
                 // for /state_conflict
                 // _rejectState

                var rejectedStates = request["rejected_state_refs"];
                var rejectedStatesString = "";
                for (var i = 0; i < rejectedStates.length; i++)
                {
                    rejectedStatesString += rejectedStates[i]["state_machine_id"] + " ";
                }
                var stateRef = request["state_ref"];

                console.log("SpotiAds: We see /state_conflict. rejected_state_refs: " + rejectedStatesString + ", current state_machine_id: " + stateRef["state_machine_id"]);
                for (var key of Object.keys(commands))
                {
                    var payload = data["commands"][key];
                    var stateMachine = data["commands"][key]["state_machine"];           
                    var currentStateIndex = data["commands"][key]["state_ref"]["state_index"];
                    var commandType = data["commands"][key]["type"];

                    if (commandType == "replace_state")
                    {

                        // TODO: it's possible that data["commands"][key]["prev_state_ref"] will be different that the current state machine, states will be rejected,
                        //       which will cause Spotify to request /state_conflict. see _rejectState(). Is it our fault?

                        if (lastRequestedStateRef && payload["prev_state_ref"] && payload["prev_state_ref"]["state_id"] != requestedStateRef["state_id"])
                        {
                            // Satisfy Spotify's flow in _replaceState (to not get state reject):
                            // if (!this._isCurrentStateRef(t.prev_state_ref))
                            debugger;
                            console.log("SpotiAds: Changing prev_state_ref from " + payload["prev_state_ref"]["state_id"] + " to " + requestedStateRef["state_id"] + " (state_conflict)");
                            data["commands"][key]["prev_state_ref"]["state_id"] = requestedStateRef["state_id"];
                            data["commands"][key]["prev_state_ref"]["state_machine_id"] = requestedStateRef["state_machine_id"];
                        }

                        data["commands"][key]["state_machine"] = await manipulateStateMachine(stateMachine, currentStateIndex, true, "state_conflict_replace_state_command");
            
                    }                    
                }

                isFetchInterceptionWorking = true;
            }
            
            return data;

        }).catch(function(reason)
        {
            console.error(reason);
            return originalJsonPromise;
        });

        };

        return statesManipuationQueue.enqueue(promise, null);

    }.bind(this, request);

    var manipulatedJson = responseBody.json;
    responseBody.text = function()
    {
        return manipulatedJson.call(responseBody)
            .then(function(data) { return data == null ? "" : JSON.stringify(data); })
            .catch(function() { return originalTextPromise; });
    };

    return responseBody;
}

async function manipulateStateMachine(stateMachine, startingStateIndex, isReplacingState, debug_source="", requestedStateRef)
{
    var didRequestFutureStates = false;

    do
    {
        var removedAds = false;

        var originalStateMachineId = stateMachine["state_machine_id"];
        var originalStateId = stateMachine["states"][startingStateIndex]["state_id"];
        
        console.log("SpotiAds: We see state machine: " + getStateMachineDestripction(stateMachine) + " (state machine id: " + stateMachine["state_machine_id"] + ", source:" + debug_source + ")");

        for (var i = 0; i < stateMachine["states"].length; i++)
        {
            var state = stateMachine["states"][i];
            var stateId = stateMachine["states"][i]["state_id"];
            var currentStateIdNormalized = getFutureStateId(stateId);
            
            var trackID = state["track"];
            var track = stateMachine["tracks"][trackID];

            if (track == null) continue; // might happen for filler states

            var trackURI = track["metadata"]["uri"];
            var trackName = track["metadata"]["name"];


            var newState = structuredClone(state);

            if (isAd(state, stateMachine))
            {   
                console.log("SpotifyAdRemover: Encountered ad in " + trackURI);

                newState = getNextAdFreeState(stateMachine, stateId, i);
                if (isAd(newState, stateMachine))
                {
                    // We can't really skip over this state because we don't know where to skip to.
                    // We will request even more states, or, if this fails, at least shorten the ad.
                    console.log("SpotiAds: Requesting future state machine.");
                    
                    try
                    {
                        var [nextNextState, futureStateMachine] = await getNextAdFreeStateFromFutureStateMachine(stateMachine, newState);
                        if (nextNextState != null)
                        {
                            newState = nextNextState;

                            var originalNextStateId = newState["state_id"];

                            var nextTrackName = futureStateMachine["tracks"][newState["track"]]["metadata"]["name"];
                            console.log("SpotiAds: after the ad we have track '" + nextTrackName + "'.");

                            
                            // Fix the new state to be suitable for replacing in the currenet state machine.
                            console.log("Spotiads: Inserting new state from future state machine");
                            var wantedStateId = state["state_id"];
                            var [fixedState, fixedStateMachine] = fixStateForOldStateMachine(newState, futureStateMachine, wantedStateId, stateMachine);
                            newState = fixedState;
                            stateMachine = fixedStateMachine;

                                
                            if (i == startingStateIndex && !isReplacingState) 
                            {
                                // Our new state is going to be played now, let's point the player at the future state machine.
                                newState["state_id"] = originalNextStateId;
                                stateMachine["state_machine_id"] = futureStateMachine["state_machine_id"];

                                console.log("SpotifyAdRemover: Removed ad at " + trackURI + ", more complex flow");
                            }
                        }
                        else
                        {
                            state = shortenedState(state, track);
                            console.log("SpotifyAdRemover: Shortned ad");
                            debugger;
                        }
                        
                    }
                    catch (exception)
                    {
                        state = shortenedState(state, track);
                        console.log("SpotifyAdRemover: Shortned ad at " + trackURI + " due to exception:");
                        console.error(exception);
                        console.error(exception.stack);
                    }

                    didRequestFutureStates = true;
                }
                else
                {
                    console.log("SpotiAds: after the ad we have track '" + nextTrackName + "'. (easy flow)");
                }

                // We don't want tracks with no transitions
                // We'll request more states to discover the better state with the transitions
                if ((newState["transitions"]["advance"] == null && newState["disallow_seeking"] == true) && !isAd(newState, futureStateMachine))
                {
                    var track = stateMachine["tracks"][newState["track"]];
                    var trackName = track["metadata"]["name"];

                    console.log("SpotiAds: Encountered a track '" + trackName + "' that disallows seeking. Requesting more states");
                    
                    [futureStateMachine, stateRef] = await getStates(stateMachine["state_machine_id"], newState["state_id"]);
                    if (futureStateMachine != null)
                    {
                        newState = futureStateMachine["states"][stateRef["state_index"]];
                        
                        console.log("Spotiads: Inserting fixed track with transitions from future state machine");
                        var wantedStateId = state["state_id"];
                        var [fixedState, fixedStateMachine] = fixStateForOldStateMachine(newState, futureStateMachine, wantedStateId, stateMachine);
                        newState = fixedState;
                        stateMachine = fixedStateMachine;
                    }
                    else
                    {
                        console.log("SpotiAds: Can't get more states, hacking the next state");
                        debugger;

                        newState["disallow_seeking"] = false;
                        newState["restrictions"] = {};
                    }

                    if (i == startingStateIndex && !isReplacingState) 
                    {
                        // Our new state is going to be played now, let's point the player at the future state machine.
                        newState["state_id"] = originalNextStateId;
                        stateMachine["state_machine_id"] = futureStateMachine["state_machine_id"];

                        console.log("SpotifyAdRemover: Removed ad at " + trackURI + ", more complex flow (2)");
                    }

                    didRequestFutureStates = true;
                    
                }

                currentStateIdNormalized = getFutureStateId(newState["state_id"]);

                if (newState != null && state["state_id"] != newState["state_id"]) 
                {
                    // We succesfully found the next state after the ad.
                    // Remove ads in the casual flow
                    // Make this state equal to the next one.
                    state = newState;

                    tamperedStatesMap[currentStateIdNormalized] = trackURI;

                    removedAds = true;
                }

                // Replace the current state.
                stateMachine["states"][i] = state;
            }

            if (i == startingStateIndex && !isReplacingState && tamperedStatesMap[currentStateIdNormalized] != null) 
            {
                // Our new ad-free state is going to be played now.
                var removedAdUri = tamperedStatesMap[currentStateIdNormalized];
                console.log("SpotifyAdRemover: Removed ad at " + removedAdUri);
                onAdRemoved(removedAdUri);
            }

        }

    }
    while (removedAds);

    stateMachine = tryToRemoveAdTracks(stateMachine);

    if (requestedStateRef != null)
    {
        var manipulatedStateId = stateMachine["states"][startingStateIndex]["state_id"];
        var requestedStateId = requestedStateRef["state_id"];
        if (manipulatedStateId != requestedStateId)
        {
            // We need to satisfy Spotify's check that the requested state_id equals to the returned state_id (in _handleStateUpdateResponse):
            // return (null == s ? void 0 : s.state_id) !== (null == t ? void 0 : t.state_id) || (a.setStateMachine(i),
            console.log("SpotiAds: Changing state_id to " + requestedStateId + " instead of " + manipulatedStateId + " (end of manipulateStateMachine)");
            stateMachine["states"][startingStateIndex]["state_id"] = requestedStateId;
        }
    }

    if (debug_source != "track_data_finalized")
        lastReceivedStateMachine = stateMachine;

    currentTracks = stateMachine["tracks"];

    if (didRequestFutureStates)
    {
        // make the original states request again to update the state to the original
        console.log("SpotiAds: Putting the state machine back to the original state");
        getStates(originalStateMachineId, originalStateId);
    }

    return stateMachine;
}

// Example use:
// var stateAfterCurrent = stateMachine["states"][stateMachine["states"][startingStateIndex]["transitions"]["advance"]["state_index"]];

// if ((stateAfterCurrent["transitions"]["advance"] == null && stateAfterCurrent["disallow_seeking"] == true) && !isAd(stateAfterCurrent, stateMachine))
// {
//     console.log(stateMachine);
//     debugger;
//     var [fixedState, fixedStateMachine] = await fetchAndFixStateWithNoTransitionsFromFuture(stateMachine, stateAfterCurrent);
//     stateMachine = fixedStateMachine;
// }
async function fetchAndFixStateWithNoTransitionsFromFuture(stateMachine, stateMachineWithoutTransitions)
{
    var originalNextStateId = stateMachineWithoutTransitions["state_id"];

    var [futureStateMachine, stateRef] = await getStates(stateMachine["state_machine_id"], stateMachineWithoutTransitions["state_id"]);
    if (futureStateMachine != null)
    {
        var newState = futureStateMachine["states"][stateRef["state_index"]];

        var nextTrackName = futureStateMachine["tracks"][newState["track"]]["metadata"]["name"];
        console.log("SpotiAds: after the ad we have track '" + nextTrackName + "'.");

        
        // Fix the new state to be suitable for replacing in the currenet state machine.
        console.log("Spotiads: Inserting fixed track with transitions from future state machine");
        var [fixedState, fixedStateMachine] = fixStateForOldStateMachine(newState, futureStateMachine, originalNextStateId, stateMachine);

        for (var i = 0; i < stateMachine["states"].length; i++)
        {
            var state = stateMachine["states"][i];
            if (state["state_id"] == originalNextStateId)
            {
                // Replace the original state with the fixed state from the future state machine
                fixedStateMachine["states"][i] = fixedState
            }
        }
    }
    else
    {
        debugger;
    }
        
    return [fixedState, fixedStateMachine];
    
}

async function getNextAdFreeStateFromFutureStateMachine(stateMachine, nextState)
{
    try
    {
        var maxAttempts = 5;
        var j = 0;
        var futureStateMachine = stateMachine;
        do
        {
            var stateMachineId = futureStateMachine["state_machine_id"];
            var stateId = nextState["state_id"];

            if (nextState["state_id"].includes("future_"))
            {
                stateMachineId = nextState["state_id"].split("+")[1];
                stateId = nextState["state_id"].split("+")[2];
            }

            [futureStateMachine, stateRef] = await getStates(stateMachineId, stateId);
            nextState = getNextAdFreeState(futureStateMachine, stateId);

            j++;
        }
        while (isAd(nextState, futureStateMachine) && j < maxAttempts)
        
        if (isAd(nextState, futureStateMachine))
        {
            // print out debugging information
            console.error("could not find the next ad-free state. state machine was:");
            console.error(futureStateMachine);
            debugger;
            return [null, futureStateMachine];
        }

    }
    catch (exception)
    {
        console.error(exception);
        console.error(exception.stack);

        return [null, futureStateMachine];
    }

    return [nextState, futureStateMachine];
}

function stateIdForFuture(fututreStateMachineId, futureStateId)
{
    return "_future_+" + fututreStateMachineId + "+" + futureStateId;
    //return futureStateId;
}

function fixStateForOldStateMachine(stateFromNewStateMachineToFix, futureStateMachine, expectedStateId, stateMachine)
{
    var futureStateMachineId = futureStateMachine["state_machine_id"];
    stateFromNewStateMachineToFix["state_id"] = stateIdForFuture(futureStateMachineId, stateFromNewStateMachineToFix["state_id"]);
    var track = futureStateMachine["tracks"][stateFromNewStateMachineToFix["track"]];
    stateMachine["tracks"].push(track);
    stateFromNewStateMachineToFix["track"] = stateMachine["tracks"].length - 1;

    // Fix transitions
    // TODO: we can do this recursively
    for (const [key, value] of Object.entries(stateFromNewStateMachineToFix["transitions"]))
    {
        if (value == null) continue;

        var transitionStateId = value["state_index"];
        var transitionState = futureStateMachine["states"][transitionStateId];
        if (transitionState == null) continue; // this might happen, maybe it means "fetch for more states"

        var track = futureStateMachine["tracks"][transitionState["track"]];
        stateMachine["tracks"].push(track);
        transitionState["track"] = stateMachine["tracks"].length - 1;
        transitionState["state_id"] = stateIdForFuture(futureStateMachineId , transitionState["state_id"]);

        stateMachine["states"].push(transitionState);
        stateFromNewStateMachineToFix["transitions"][key]["state_index"] = stateMachine["states"].length - 1;

    }

    // Maybe we don't want that. let the calling code do this in a more controlled fashion
    // for (var i = 0; i < stateMachine["states"].length; i++)
    // {
    //     var state = stateMachine["states"][i];
    //     if (state["state_id"] == expectedStateId)
    //     {
    //         // Replace the original state with the fixed state from the future state machine
    //         stateMachine[i] = stateFromNewStateMachineToFix
    //     }
    // }

    return [stateFromNewStateMachineToFix, stateMachine];
}

function shortenedState(state, track)
{
    var trackDuration = track["metadata"]["duration"];

    state["disallow_seeking"] = false;
    state["restrictions"] = {};
    state["initial_playback_position"] = trackDuration;
    state["position_offset"] = trackDuration;

    return state;
}

async function getStates(stateMachineId, startingStateId, maxRetries = 3)
{
    if (startingStateId.includes("future_"))
    {
        console.log("SpotiAds: getStates: changing request to reflect future state machine");

        var futureState = resolveFutureState(stateMachineId, startingStateId);
        stateMachineId = futureState.state_machine_id;
        startingStateId = futureState.state_id;
    }

    var statesUrl = "https://spclient.wg.spotify.com/track-playback/v1/devices/" + deviceId + "/state";
    var body = {"seq_num":0,"state_ref":{"state_machine_id":stateMachineId, "state_id": startingStateId,"paused":false},
            "sub_state":{"playback_speed":1,"position":0,"duration":0,"stream_time":0,"media_type":"AUDIO","bitrate":160000},"previous_position":0
            ,"debug_source":"resume"};

    var authorizationHeaderToPut = authorizationHeader ? authorizationHeader : "Bearer " + accessToken;
    var clientTokenToPut = clientToken ? clientToken : "";

    var result = await originalFetch.call(window, statesUrl,{method: 'PUT', headers: {
        'Authorization': authorizationHeaderToPut, 'client-token': clientTokenToPut,  'Content-Type': 'application/json'}, 
         body: JSON.stringify(body)});
    if (result.status != 200) 
    {

        if (result.status == 204)
        {
            // TODO: what does 204 No Content mean? no future state machine known?
        }
        // Assume the access token has expired without checking it too much.
        // var resultJson = await result.json();
        // var looksExpired = (resultJson["error"] && resultJson["error"]["message"] == "The access token expired")

        onStateMachineError(result.status);
        throw Error("SpotiAds: Failed to get states, http status code " + result.status);

        // // Refresh the access token and try again.
        // await refreshAccessToken();
        // result = await originalFetch.call(window, statesUrl,{method: 'PUT', headers: {'Authorization': "Bearer " + accessToken, 'Content-Type': 'application/json'}, 
        //                                                     body: JSON.stringify(body)});
    }

    // TODO: There is a case where the request will return a 502 Error code.
    // This will return a null stateMachine, and just shorten the ad instead of removing it.
    // Retry for now
    
    var resultJson = await result.json();
    var stateMachine = resultJson["state_machine"];
    var stateRef = resultJson["updated_state_ref"];
    if (!stateMachine)
    {
        debugger;
        if (maxRetries > 0)
            return getStates(stateMachineId, startingStateId, --maxRetries)
    }

    return [stateMachine, stateRef];
}

function* statesGenerator(states, startingStateIndex = 2, nextStateName = "skip_next")
{
    var currentState = states[startingStateIndex];
    var iterationCount = 0;

    for (var state = currentState; state != undefined; state = states[state["transitions"][nextStateName]["state_index"]])
    {
        iterationCount++;

        yield state;

        var nextTransition = state["transitions"][nextStateName];
        if (nextTransition == undefined) break;
    }

    return iterationCount;
}

function getNextAdFreeState(stateMachine, stateId, startingStateIndex = 2, excludeAds = true)
{
    var states = stateMachine["states"];
    var tracks = stateMachine["tracks"];
    var previousState = null;

    var foundTrack = false;
    var foundState = false;
    for (var state of statesGenerator(states, startingStateIndex, "advance"))
    {
        var trackID = state["track"];
        var track = tracks[trackID];
        
        // if (foundTrack) 
        // {
        //     if (excludeAds && track["content_type"] == "AD") continue;
        //     return state;
        // }
        if (foundState) 
        {
            if (excludeAds && track["content_type"] == "AD") continue;
            return state;
        }

        if (previousState == state)
        {
            console.error("Cyclic state machine detected.");
            debugger;
            return state;
        }

        //foundTrack = (track["metadata"]["uri"] == sourceTrack["metadata"]["uri"]);
        foundState = state["state_id"] == stateId;
        previousState = state;

    }

    return state;
}

function getStateMachineDestripction(stateMachine, startingStateIndex = 2)
{
    var stateMachineString = "";
    for (var state of statesGenerator(stateMachine["states"], startingStateIndex, "advance"))
    {
        var trackID = state["track"];
        var track = stateMachine["tracks"][trackID];
        var trackName = track["metadata"]["name"];

        if (isAd(state, stateMachine))
        {
            trackName = "[AD] " + trackName;
        }

        stateMachineString += trackName + " > ";
    }

    return stateMachineString;
}

function getFutureStateId(stateId)
{
    if (stateId.includes("future_"))
        stateId = stateId.split("+")[2];

    return stateId;
}

function getPreviousState(stateMachine, sourceTrack, startingStateIndex = 2)
{
    var states = stateMachine["states"];
    var tracks = stateMachine["tracks"];
    
    var foundTrack = false;
    for (var state of statesGenerator(states, startingStateIndex, "advance"))
    {
        if (state["transitions"]["advance"] == null) return null;
        
        var nextState = states[state["transitions"]["advance"]["state_index"]];
        var nextStateTrack = tracks[nextState["track"]];

        if (nextStateTrack["metadata"]["uri"] == sourceTrack["metadata"]["uri"])
        {
            return state;
        }

    }

    return null;
}

// TODO: this function does not actually help in removing ads, it's useless
function tryToRemoveAdTracks(stateMachine)
{
    var tracks = stateMachine["tracks"];

    for (var i = 0; i < tracks.length; i++)
    {
        if (isAdTrack(tracks[i]))
        {
            //console.log("SpotiAds: trying to remove ad track " + tracks[i]["metadata"]["uri"]);
            //debugger;
            tracks[i] = null;
        }
    }

    stateMachine["tracks"] = tracks;
    return stateMachine;
}

function isAd(state, stateMachine)
{
    var states = stateMachine["states"];
    var tracks = stateMachine["tracks"];

    var trackID = state["track"];
    var track = tracks[trackID];

    if (state["state_id"].includes("filler"))
    {
        //console.log("SpotiAds: Encountered filler state, assuming not an ad");
        return false;
    }

    return isAdTrack(track);
}

function isAdTrack(track)
{
    if (track == null) return false;

    var trackURI = track["metadata"]["uri"];

    return trackURI.includes(":ad:");
}

//
// Graphics
//

function onMainUIReady(addedNode)
{
    if (document.getElementById("snackbar")) return;
    if (addedNode == null) addedNode = document.getElementById("main");

    var snackbar = document.createElement('div');
    snackbar.setAttribute("id", "snackbar");
    addedNode.appendChild(snackbar);
}

function onAdRemoved(trackURI, skipped = false)
{
    if (!removedAdsList.includes(trackURI))
    {
        removedAdsList.push(trackURI);
        if (skipped)
            showToast("Skipped ad");
        else
            showToast("Removed ad");

        totalAdsRemoved++;

        document.dispatchEvent(new CustomEvent('updateCounter', {detail: totalAdsRemoved}));
    }
}

var lastMissedAdTime = 0;

function onAdCouldntBeRemoved(trackURI)
{
    console.log("SpotifyAdRemover: Could not remove ad at " + trackURI + " because it is currently playing");

    var now = new Date();

    if (now - lastMissedAdTime > 60000)
    {
        Swal.fire({
            title: "Can't remove ad",
            html: "It appears that an ad was missed and couldn't be removed. Please report that back to the developer.",
            icon: "warning",
            width: 600,
            confirmButtonColor: "#DD6B55",
            confirmButtonText: "Got it",
            heightAuto: false
        });
    }

    lastMissedAdTime = now;
}

var lastStateMachineErrorTime = 0;

function onStateMachineError(errorCode)
{
    var now = new Date();

    if (now - lastStateMachineErrorTime > 60000)
    {
        Swal.fire({
            title: "Queue Error",
            html: "It appears that for some reason SpotiAds could not retrieve the next state. Please refresh, and perhaps report that back to the developer with error code: " + errorCode,
            icon: "warning",
            width: 600,
            confirmButtonColor: "#DD6B55",
            confirmButtonText: "Got it",
            heightAuto: false
        });
    }

    lastStateMachineErrorTime = now;
}


var lastTooMayyReqeustsErrorTime = 0;

function onTooManyRequestsError()
{
    var now = new Date();

    if (now - lastTooMayyReqeustsErrorTime > 9000)
    {
        Swal.fire({
            title: "You're skipping too fast",
            html: "Spotify doesn't allow users to play too many songs in such a high rate, so your queue will now break. You need to cooldown for a minute or so, then try playing again.",
            icon: "warning",
            width: 600,
            confirmButtonColor: "#DD6B55",
            confirmButtonText: "Got it",
            heightAuto: false
        });
    }

    lastTooMayyReqeustsErrorTime = now;
}

function showToast(text)
{
    var snackbar = document.getElementById("snackbar");
    snackbar.innerText = text;
    snackbar.className = "show";

    setTimeout(function(){ snackbar.className = snackbar.className.replace("show", ""); }, 3000);
}

function onSongResumed()
{
    setTimeout(checkInterception, 5000);
}

function checkInterception()
{
    var isInterceptionWorking = isFetchInterceptionWorking && isWebScoketInterceptionWorking;
    if (isInterceptionWorking)
    {
        if (!didCheckForInterception) 
            console.log("SpotifyAdRemover: Interception is working.");
        didCheckForInterception = true;
    }
    else if (!didShowInterceptionWarning && !didShowMultiDeviceWarning)
    {
        Swal.fire({
            title: "Oops...",
            html: "Spotify Ads Remover has detected that interception is not fully working. Please try refreshing this page, or, if the problem presists, writing back to the developer.",
            icon: "error",
            width: 600,
            confirmButtonColor: "#DD6B55",
            confirmButtonText: "OK",
            heightAuto: false
        });

        didShowInterceptionWarning = true;
    }
}

function showMultiDeviceWarning()
{
    if (!didShowMultiDeviceWarning)
    {
        Swal.fire({
            title: "Another device is playing",
            html: "Please note that Spotify Ads Remover can't control over other playing devices, so ads will not be removed unless audio will play from this tab.",
            icon: "warning",
            width: 500,
            confirmButtonColor: "#DD6B55",
            confirmButtonText: "OK",
            heightAuto: false
        });

        didShowMultiDeviceWarning = true;
    }
}

function startObserving()
{
    var mutationObserver = new MutationObserver(function (mutationList)
    {
        mutationList.forEach( (mutation) => {
            switch(mutation.type) {
              case 'childList':
                /* One or more children have been added to and/or removed
                   from the tree. */
                   var addedNodes = mutation.addedNodes;
       
                   for (var j = 0; j < addedNodes.length; j++)
                   {
                       var addedNode = addedNodes[j];
                       if (addedNode.getAttribute == undefined) continue;
           
                       if (addedNode.getAttribute("role") == "row")
                       {
                           // Song row added.
                       }
       
                       if (addedNode.id && addedNode.id.includes("main"))
                       {
                           onMainUIReady(addedNode);
                           setTimeout(onMainUIReady, 2000); // seems like "main" gets deleted after a while
                       }
                   }
                   
                break;
              case 'attributes':
                /* An attribute value changed on the element in
                   mutation.target. */
                   var changedNode = mutation.target;
                   if (changedNode.getAttribute("aria-label") == "Pause")
                   {
                        onSongResumed();
                   }
                   
                break;
            }
          });
    });
    mutationObserver.observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ["aria-label"] });

    setTimeout(function()
    {
        if (document.getElementById("main"))
        {
            var mainElement = document.getElementById("main");
            onMainUIReady(mainElement);
        }

    }, 9000);
}

// _parseProvidedToken
//_refreshToken
// _lastToken
// async function refreshAccessToken()
// {
//     console.log("SpotiAds: Refreshing access token.");

//     var getTokenUrl = "https://open.spotify.com/get_access_token?reason=transport&productType=web_player&totp=824945&totpVer=5";

//     // get access token
//     var result = await fetch(getTokenUrl, {credentials: "same-origin"});
//     var resultJson = await result.json();

//     if (result.status != 200)
//     {
//         console.error("SpotiAds: Could not refresh access token. error:");
//         console.error(resultJson);
//         throw "Can't refresh access token";
//     }
//     accessToken = resultJson["accessToken"];
// }

function futureStateKey(machineId, stateId)
{
    return JSON.stringify([machineId, stateId]);
}

function resolveFutureState(machineId, stateId)
{
    var updated = updatedFutureStates.get(futureStateKey(machineId, stateId));
    if (updated) return updated;
    var parts = stateId.split("+");
    return {state_machine_id: parts[1], state_id: parts[2]};
}

function matchesPreviousState(previous)
{
    var alias = lastRequestedStateRef.state_id;
    var machine = lastReceivedStateMachine.state_machine_id;
    var updated = updatedFutureStates.get(futureStateKey(machine, alias));
    if (!updated) return !updatedFutureStates.has(futureStateKey(previous.state_machine_id, alias));
    return previous.state_machine_id === machine && previous.state_id === updated.state_id &&
        previous.paused === updated.paused;
}
