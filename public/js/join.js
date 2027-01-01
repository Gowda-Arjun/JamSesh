function loadScript(src) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
    });
}

// Load timesync before running anything else
loadScript("https://unpkg.com/timesync/dist/timesync.min.js").then(() => {
    console.log("✅ timesync loaded");

    // === Time sync setup ===
    var ts = timesync.create({
        server: '/timesync',
        interval: 5000
    });

    // tells how far off device's clock is from server's clock
    let timeOffset = 0;
    ts.on('change', function (offset) {
        timeOffset = offset;
        console.log('Clock offset from server:', offset, 'ms');
    });


    const FIXED_DELAY_MS = 400;
    const SYNC_INTERVAL_MS = 2000;
    const LATENCY_EMA_ALPHA = 0.3;
    const DELAY_CHANGE_THRESHOLD_MS = 5;

    let ws;
    let clientId = null;
    const peerConnections = {};
    let isCallInProgress = false;
    let startCall = false;
    const iceServers = [];
    let allParticipants = [];
    let unlockedAudioCtx = null;
    let enableAudioBtn = null;

    const BITRATE_LEVELS = {
        HIGH: 192000,   // 192 kbps 
        MEDIUM: 96000,
        LOW: 48000,
    };
    const ADAPTATION_INTERVAL_MS = 5000; // check network every 5 seconds

    //html references
    const remoteAudio = document.getElementById('remoteAudio');

    startBtn.disabled = true;

    function getOrCreateEnableAudioButton() {
        if (enableAudioBtn) return enableAudioBtn;
        const controls = document.getElementById('controls');
        if (!controls) return null;

        enableAudioBtn = document.createElement('button');
        enableAudioBtn.id = 'enableAudioBtn';
        enableAudioBtn.textContent = 'Enable Audio';
        enableAudioBtn.style.display = 'none';
        enableAudioBtn.addEventListener('click', () => {
            resumeSuspendedAudio();
        });
        controls.prepend(enableAudioBtn);
        return enableAudioBtn;
    }

    function hasSuspendedAudioContext() {
        return Object.values(peerConnections).some(
            peer => peer && peer.audioCtx && peer.audioCtx.state === 'suspended'
        );
    }

    function updateEnableAudioButtonVisibility() {
        const shouldShow = hasSuspendedAudioContext();
        const btn = shouldShow ? getOrCreateEnableAudioButton() : enableAudioBtn;
        if (btn) {
            btn.style.display = shouldShow ? 'inline-block' : 'none';
        }
    }

    function resumeSuspendedAudio() {
        const activePeersWithCtx = Object.values(peerConnections).filter(
            peer => peer && peer.audioCtx && peer.audioCtx.state !== 'closed'
        );

        if (activePeersWithCtx.length > 0) {
            for (const peer of activePeersWithCtx) {
                if (peer.audioCtx.state === 'suspended') {
                    peer.audioCtx.resume()
                        .then(() => updateEnableAudioButtonVisibility())
                        .catch(e => {
                            console.warn('[audio] Failed to resume AudioContext:', e);
                            updateEnableAudioButtonVisibility();
                        });
                }
            }
            if (remoteAudio && remoteAudio.srcObject && remoteAudio.paused) {
                remoteAudio.play().catch(() => {});
            }
            return;
        }

        const AudioCtxCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtxCtor) return;

        if (!unlockedAudioCtx || unlockedAudioCtx.state === 'closed') {
            unlockedAudioCtx = new AudioCtxCtor();
        }
        if (unlockedAudioCtx.state === 'suspended') {
            unlockedAudioCtx.resume().catch(() => {});
        }
    }

    function cleanupPeer(peerId) {
        const peer = peerConnections[peerId];
        if (!peer) return;

        if (peer.monitorInterval) {
            clearInterval(peer.monitorInterval);
            peer.monitorInterval = null;
        }
        if (peer.syncInterval) {
            clearInterval(peer.syncInterval);
            peer.syncInterval = null;
        }
        if (peer.sinkAudio) {
            peer.sinkAudio.srcObject = null;
            peer.sinkAudio = null;
        }
        if (peer.audioCtx) {
            peer.audioCtx.onstatechange = null;
            if (peer.audioCtx.state !== 'closed') {
                peer.audioCtx.close().catch(() => {});
            }
            peer.audioCtx = null;
        }
        if (peer.pc) {
            peer.pc.close();
        }
        delete peerConnections[peerId];
        updateEnableAudioButtonVisibility();
    }

    const init = () => {
        const handleUserGesture = () => {
            resumeSuspendedAudio();
        };
        document.addEventListener('click', handleUserGesture);
        document.addEventListener('keydown', handleUserGesture);
        document.addEventListener('touchstart', handleUserGesture, { passive: true });

        const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${wsProtocol}//${window.location.host}`);
        ws.onopen = () => {
            console.log("Websocket connected");
        };

        ws.onmessage = handleSignalingMessage;

        ws.onclose = () => {
            // Closing the connection
            console.log('WebSocket disconnected.');
            endCall();
        };

        ws.onerror = (err) => {
            // Error occured
            console.error('WebSocket error:', err);
            endCall();
        };

        startBtn.addEventListener('click', async () => {
            // Only allow the button to be clicked once
            if (isCallInProgress) {
                console.log("Call is already in progress.");
                return;
            }

            // Disable the start button and enable the end button
            startBtn.disabled = true;
            endBtn.disabled = false;
            isCallInProgress = true;
        });

        endBtn.addEventListener('click', () => {
            if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({
                    type: 'end-call',
                    code: roomCode,
                    role: 'join'
                })); // end call mesg to signalling server
            }
            endCall();
        });
    }

    async function handleSignalingMessage(event) {

        const data = JSON.parse(event.data);
        switch (data.type) {
            case 'init': {
                clientId = data.clientId;
                window.currentClientId = clientId;
                const urlParams = new URLSearchParams(window.location.search);
                const roomCode = urlParams.get('code');
                const username = urlParams.get('username');
                ws.send(JSON.stringify({ type: 'joinroom', code: roomCode, from: clientId, username: username }));
                break;
            }
            case 'join_success': {
                console.log(`Joiner successfully joined room ${data.code}.`);
                allParticipants = data.participants;
                if (typeof window.updateParticipantList === 'function') {
                    window.updateParticipantList(allParticipants);
                }
                break;
            }

            case 'user-joined': {
                const newParticipant = data.newParticipant;
                if (!newParticipant) break;

                console.log(`New user ${newParticipant.username} joined.`);
                allParticipants.push(newParticipant);
                if (typeof window.updateParticipantList === 'function') {
                    window.updateParticipantList(allParticipants);
                }
                break;
            }

            case 'client-left': {
                const leavingParticipant = data.participant;
                if (!leavingParticipant) break;

                console.log(`Client ${leavingParticipant.username} left.`);
                allParticipants = allParticipants.filter(p => p.id !== leavingParticipant.id);
                if (typeof window.updateParticipantList === 'function') {
                    window.updateParticipantList(allParticipants);
                }
                if (peerConnections[leavingParticipant.id]) {
                    cleanupPeer(leavingParticipant.id);
                    if (Object.keys(peerConnections).length === 0 && remoteAudio) {
                        remoteAudio.srcObject = null;
                    }
                }
                break;
            }

            case 'start-call': {
                startCall = true;
                startBtn.disabled = false;
                return;
            }

            case 'offer': {
                const offererId = data.from;
                // get the pc instance from our stored object
                let pc = peerConnections[offererId]?.pc;

                if (!pc) {
                    pc = await createPeerConnection(offererId);
                    peerConnections[offererId] = { pc: pc };
                }

                await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);

                ws.send(JSON.stringify({
                    type: 'answer',
                    sdp: pc.localDescription,
                    to: data.from,
                    from: clientId
                }));

                isCallInProgress = true;
                endBtn.disabled = false;
                startBtn.disabled = true;
                console.log("Received and answered an offer from the master.");
                break;
            }

            case 'ice-candidate': {
                const peerId = data.from;
                const pc = peerConnections[peerId]?.pc;
                if (pc && data.candidate) {
                    try {
                        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
                    } catch (e) {
                        console.warn('ICE candidate error:', e);
                    }
                } else {
                    console.warn(`ICE candidate received for unknown peer ${peerId} or no candidate data.`);
                }
                break;
            }

            case 'end-call':
                endCall();
                startCall = false;
                break;
        }
    }

    async function createPeerConnection(peerId) {

        const sessionIceServers = [...iceServers];
        try {
            const response = await fetch("/api/get-turn-credentials");
            if (response.ok) {
                const turnServers = await response.json();
                if (Array.isArray(turnServers) && turnServers.length > 0) {
                    sessionIceServers.push(...turnServers); // Add fetched TURN to the session array
                    console.log("Fetched TURN credentials and added to iceServers.");
                } else {
                    console.warn("No TURN credentials fetched, proceeding with just STUN servers.");
                }
            } else {
                console.warn(`Failed to fetch TURN credentials: ${response.status} ${response.statusText}`);
            }
        } catch (e) {
            console.error("Error fetching TURN credentials:", e);
        }

        const pc = new RTCPeerConnection({ iceServers: sessionIceServers });
        console.log('PeerConnection initialized.');

        pc.ontrack = event => {
            // plays audio
            console.log('Remote track received', event.streams[0]);

            const peer = peerConnections[peerId];
            if (peer && peer.syncInterval) {
                clearInterval(peer.syncInterval);
                peer.syncInterval = null;
            }
            if (peer && peer.sinkAudio) {
                peer.sinkAudio.srcObject = null;
                peer.sinkAudio = null;
            }
            if (peer && peer.audioCtx) {
                peer.audioCtx.onstatechange = null;
                peer.audioCtx.close().catch(() => {});
            }

            // Attach the raw WebRTC stream to a muted off-DOM audio element so Chromium
            // keeps pumping audio into MediaStreamAudioSourceNode without playing
            // un-delayed raw audio alongside the DelayNode output.
            const sinkAudio = new Audio();
            sinkAudio.muted = true;
            sinkAudio.srcObject = event.streams[0];
            sinkAudio.play().catch(() => {});

            let audioCtx;
            if (unlockedAudioCtx && unlockedAudioCtx.state !== 'closed') {
                audioCtx = unlockedAudioCtx;
                unlockedAudioCtx = null;
            } else {
                audioCtx = new (window.AudioContext || window.webkitAudioContext)();
            }
            audioCtx.onstatechange = () => {
                updateEnableAudioButtonVisibility();
            };
            const source = audioCtx.createMediaStreamSource(event.streams[0]);
            const maxDelaySec = Math.max(1, FIXED_DELAY_MS / 1000);
            const delayNode = audioCtx.createDelay(maxDelaySec);

            // Start at the full target delay while ICE/RTP stabilizes, then adjust
            // dynamically from steady-state WebRTC stats instead of offer handshake time.
            const initialDelaySec = Math.min(maxDelaySec, FIXED_DELAY_MS / 1000);
            delayNode.delayTime.setValueAtTime(initialDelaySec, audioCtx.currentTime);
            source.connect(delayNode);

            if (remoteAudio) {
                const delayedDestination = audioCtx.createMediaStreamDestination();
                delayNode.connect(delayedDestination);
                remoteAudio.srcObject = delayedDestination.stream;
                remoteAudio.play()
                    .catch(e => {
                        console.warn("Autoplay was blocked. User must interact with the page first.", e.name);
                    });
            } else {
                console.warn("Remote audio element not found; falling back to AudioContext destination.");
                delayNode.connect(audioCtx.destination);
            }

            if (peer) {
                peer.sinkAudio = sinkAudio;
                peer.audioCtx = audioCtx;
                peer.delayNode = delayNode;
                peer.prevJitterBufferDelay = null;
                peer.prevJitterBufferEmittedCount = null;
                peer.smoothedLatencyMs = null;
                peer.lastAppliedDelayMs = FIXED_DELAY_MS;
                peer.syncInterval = setInterval(() => {
                    updateAudioSyncDelay(peerId);
                }, SYNC_INTERVAL_MS);
            }

            if (audioCtx.state === 'suspended') {
                audioCtx.resume()
                    .then(() => updateEnableAudioButtonVisibility())
                    .catch(() => updateEnableAudioButtonVisibility());
            }
            updateEnableAudioButtonVisibility();

            console.log(`[sync] Applied initial ${FIXED_DELAY_MS}ms DelayNode buffer; polling steady-state RTT every ${SYNC_INTERVAL_MS}ms.`);
            if (pc.connectionState === 'connected') {
                updateAudioSyncDelay(peerId);
            }
        }

        pc.onconnectionstatechange = () => {
            console.log(`Peer Connection State for ${peerId}:`, pc.connectionState);
            const peer = peerConnections[peerId];
            if (pc.connectionState === 'connected' && peer?.delayNode) {
                updateAudioSyncDelay(peerId);
            } else if ((pc.connectionState === 'failed' || pc.connectionState === 'closed') && peer?.syncInterval) {
                clearInterval(peer.syncInterval);
                peer.syncInterval = null;
            }
        }; // simplified

        pc.onicecandidate = event => {
            if (event.candidate) {
                ws.send(JSON.stringify({
                    type: 'ice-candidate',
                    to: peerId,
                    from: clientId,
                    candidate: event.candidate
                }));
            }
        };

        return pc;
    }

    async function measureSteadyStateAudioLatencyMs(pc, peer) {
        const stats = await pc.getStats();
        let selectedPairId = null;
        let inboundAudio = null;
        let fallbackPair = null;

        stats.forEach(report => {
            if (report.type === 'transport' && report.selectedCandidatePairId) {
                selectedPairId = report.selectedCandidatePairId;
            } else if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
                inboundAudio = report;
            } else if (
                report.type === 'candidate-pair' &&
                report.state === 'succeeded' &&
                Number.isFinite(report.currentRoundTripTime)
            ) {
                if (!fallbackPair || report.nominated) {
                    fallbackPair = report;
                }
            }
        });

        const selectedPair = selectedPairId ? stats.get(selectedPairId) : null;
        const activePair = (selectedPair && Number.isFinite(selectedPair.currentRoundTripTime))
            ? selectedPair
            : fallbackPair;

        if (!activePair || !Number.isFinite(activePair.currentRoundTripTime)) {
            return null;
        }

        const oneWayNetworkMs = (activePair.currentRoundTripTime * 1000) / 2;
        let jitterBufferMs = 0;

        if (
            inboundAudio &&
            Number.isFinite(inboundAudio.jitterBufferDelay) &&
            Number.isFinite(inboundAudio.jitterBufferEmittedCount) &&
            inboundAudio.jitterBufferEmittedCount > 0
        ) {
            const jbDelay = inboundAudio.jitterBufferDelay;
            const jbCount = inboundAudio.jitterBufferEmittedCount;

            if (
                peer.prevJitterBufferDelay != null &&
                peer.prevJitterBufferEmittedCount != null &&
                jbCount > peer.prevJitterBufferEmittedCount &&
                jbDelay >= peer.prevJitterBufferDelay
            ) {
                jitterBufferMs = ((jbDelay - peer.prevJitterBufferDelay) / (jbCount - peer.prevJitterBufferEmittedCount)) * 1000;
            } else if (peer.prevJitterBufferEmittedCount == null) {
                jitterBufferMs = (jbDelay / jbCount) * 1000;
            } else {
                jitterBufferMs = 0;
            }

            peer.prevJitterBufferDelay = jbDelay;
            peer.prevJitterBufferEmittedCount = jbCount;
        } else if (inboundAudio && Number.isFinite(inboundAudio.jitter)) {
            jitterBufferMs = inboundAudio.jitter * 1000;
        }

        return {
            totalLatencyMs: Math.max(0, oneWayNetworkMs + jitterBufferMs),
            oneWayNetworkMs,
            jitterBufferMs
        };
    }

    async function updateAudioSyncDelay(peerId) {
        const peer = peerConnections[peerId];
        if (!peer || !peer.pc || !peer.delayNode || !peer.audioCtx || peer.audioCtx.state === 'closed') {
            return;
        }

        let sample;
        try {
            sample = await measureSteadyStateAudioLatencyMs(peer.pc, peer);
        } catch (e) {
            console.warn(`[sync] Failed to read WebRTC stats for ${peerId}:`, e);
            return;
        }

        if (!sample) {
            return;
        }

        peer.smoothedLatencyMs = (peer.smoothedLatencyMs == null)
            ? sample.totalLatencyMs
            : (LATENCY_EMA_ALPHA * sample.totalLatencyMs) + ((1 - LATENCY_EMA_ALPHA) * peer.smoothedLatencyMs);

        const maxDelaySec = Math.max(1, FIXED_DELAY_MS / 1000);
        const targetDelayMs = Math.max(0, FIXED_DELAY_MS - peer.smoothedLatencyMs);
        const targetDelaySec = Math.min(maxDelaySec, targetDelayMs / 1000);

        if (peer.lastAppliedDelayMs != null && Math.abs(targetDelayMs - peer.lastAppliedDelayMs) < DELAY_CHANGE_THRESHOLD_MS) {
            return;
        }

        peer.delayNode.delayTime.setTargetAtTime(targetDelaySec, peer.audioCtx.currentTime, 0.1);
        peer.lastAppliedDelayMs = targetDelayMs;

        console.log(
            `[sync] Steady-state latency=${sample.totalLatencyMs.toFixed(1)}ms ` +
            `(network=${sample.oneWayNetworkMs.toFixed(1)}ms, jitterBuffer=${sample.jitterBufferMs.toFixed(1)}ms, ` +
            `smoothed=${peer.smoothedLatencyMs.toFixed(1)}ms) -> delayMs=${targetDelayMs.toFixed(1)}ms`
        );
    }

    // set a new bitrate for a specific peer
    async function setBitrateForPeer(peerId, newLevel) {
        const peer = peerConnections[peerId];
        if (!peer || !peer.audioSender || peer.currentBitrate === newLevel) {
            return; // no change needed/sender not ready
        }

        console.log(`adapting bitrate for ${peerId} from ${peer.currentBitrate} to ${newLevel}`);
        const params = peer.audioSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = BITRATE_LEVELS[newLevel];

        try {
            await peer.audioSender.setParameters(params);
            peer.currentBitrate = newLevel;
            console.log(`successfully set bitrate for ${peerId} to ${newLevel} (${BITRATE_LEVELS[newLevel]} bps)`);
        } catch (e) {
            console.error(`failed to set bitrate for ${peerId}:`, e);
        }
    }

    // monitoring and adapting the bitrate
    async function monitorAndAdaptBitrate(peerId) {
        const peer = peerConnections[peerId];
        if (!peer || !peer.pc || !peer.audioSender) {
            return;
        }

        const stats = await peer.pc.getStats();
        let packetLoss = 0;
        let rtt = 0;

        stats.forEach(report => {
            if (report.type === 'remote-inbound-rtp' && report.kind === 'audio') {
                // fractionLost: value b/w 0 and 1 representing packet loss 
                packetLoss = report.fractionLost;
                rtt = report.roundTripTime;
                console.log(`[stats for ${peerId}] Packet Loss: ${(packetLoss * 100).toFixed(2)}%, RTT: ${(rtt * 1000).toFixed(0)}ms`);
            }
        });

        if (packetLoss > 0.15 || rtt > 0.4) { // 15% packet loss or 400ms RTT, vansh change it if u want to
            if (peer.currentBitrate === 'HIGH') {
                setBitrateForPeer(peerId, 'MEDIUM');
            } else if (peer.currentBitrate === 'MEDIUM') {
                setBitrateForPeer(peerId, 'LOW');
            }
            return;
        }

        // if network is excellent, try to go up a level
        if (packetLoss < 0.1 && rtt < 0.25) {
            if (peer.currentBitrate === 'LOW') {
                setBitrateForPeer(peerId, 'MEDIUM');
            } else if (peer.currentBitrate === 'MEDIUM') {
                setBitrateForPeer(peerId, 'HIGH');
            }
        }
    }

    function endCall() {
        if (!isCallInProgress) {
            return;
        }

        console.log("ending call");
        isCallInProgress = false;

        // loop and clear intervals before closing connections
        for (const id of Object.keys(peerConnections)) {
            cleanupPeer(id);
        }
        if (unlockedAudioCtx && unlockedAudioCtx.state !== 'closed') {
            unlockedAudioCtx.close().catch(() => {});
            unlockedAudioCtx = null;
        }

        if (remoteAudio) remoteAudio.srcObject = null;

        startBtn.disabled = false;
        endBtn.disabled = true;
        console.log("Call ended and resources cleaned up.");
    }

    window.onload = init;
});