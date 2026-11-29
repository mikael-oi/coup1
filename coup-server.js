const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 4173);
const rooms = new Map();
const TYPES = ['duke', 'assassin', 'captain', 'ambassador', 'contessa'];

function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
}

function createDeck() {
    const deck = [];
    TYPES.forEach(type => {
        for (let i = 0; i < 3; i++) deck.push(type);
    });
    return shuffle(deck);
}

function createCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    do {
        code = '';
        for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    } while (rooms.has(code));
    return code;
}

function alive(room) {
    return room.players.filter(player => !player.eliminated);
}

function addLog(room, message) {
    room.log.unshift(message);
    if (room.log.length > 40) room.log.pop();
}

function nextTurn(room) {
    if (!room.started) return;
    const alivePlayers = alive(room);
    if (alivePlayers.length === 1) {
        room.phase = 'GAME_OVER';
        room.winnerId = alivePlayers[0].id;
        addLog(room, `الفائز هو ${alivePlayers[0].name}!`);
        return;
    }
    let checked = 0;
    do {
        room.turnIndex = (room.turnIndex + 1) % room.players.length;
        checked++;
    } while (room.players[room.turnIndex].eliminated && checked < room.players.length);
    room.phase = 'PLAYER_TURN';
    room.pendingInfluence = null;
}

function loseInfluence(room, playerId, reason) {
    const player = room.players.find(item => item.id === playerId);
    if (!player) return nextTurn(room);
    const active = player.cards.filter(card => !card.revealed);
    if (active.length === 1) {
        active[0].revealed = true;
        player.eliminated = true;
        addLog(room, `تم إقصاء ${player.name}.`);
        nextTurn(room);
        return;
    }
    room.phase = 'LOSE_INFLUENCE';
    room.pendingInfluence = { playerId, reason };
}

function publicPlayer(player) {
    return {
        id: player.id,
        name: player.name,
        isHuman: true,
        avatar: '👤',
        coins: player.coins,
        eliminated: player.eliminated,
        cards: player.cards.map(card => ({ char: card.char, revealed: card.revealed })),
        speech: ''
    };
}

function stateFor(room, viewerId) {
    const viewerIndex = room.players.findIndex(player => player.id === viewerId);
    const ordered = viewerIndex >= 0
        ? [...room.players.slice(viewerIndex), ...room.players.slice(0, viewerIndex)]
        : room.players;
    return {
        code: room.code,
        hostId: room.hostId,
        started: room.started,
        deckCount: room.deck.length,
        phase: room.phase,
        turnIndex: ordered.findIndex(player => room.players[room.turnIndex] && player.id === room.players[room.turnIndex].id),
        turnPlayerId: room.players[room.turnIndex]?.id || null,
        winnerId: room.winnerId || null,
        pendingInfluence: room.pendingInfluence || null,
        log: room.log,
        viewerId,
        players: ordered.map(player => {
            const result = publicPlayer(player);
            if (player.id !== viewerId) {
                result.cards = result.cards.map(card => card.revealed
                    ? card
                    : { char: null, revealed: false });
            }
            return result;
        })
    };
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 100000) req.destroy();
        });
        req.on('end', () => {
            try { resolve(body ? JSON.parse(body) : {}); }
            catch (error) { reject(error); }
        });
    });
}

function sendJson(res, status, value) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
    });
    res.end(JSON.stringify(value));
}

function findRoom(code) {
    return rooms.get(String(code || '').trim().toUpperCase());
}

function resolveAction(room, actorId, type, targetId) {
    const actor = room.players.find(player => player.id === actorId);
    const target = targetId ? room.players.find(player => player.id === targetId) : null;
    if (!actor || actor.eliminated) return;

    if (type === 'income') {
        actor.coins++;
        addLog(room, `حصل ${actor.name} على عملة.`);
    } else if (type === 'foreign_aid') {
        actor.coins += 2;
        addLog(room, `حصل ${actor.name} على عملتين كمساعدة خارجية.`);
    } else if (type === 'tax') {
        actor.coins += 3;
        addLog(room, `حصل ${actor.name} على 3 عملات بالضريبة.`);
    } else if (type === 'steal' && target) {
        const amount = Math.min(2, target.coins);
        target.coins -= amount;
        actor.coins += amount;
        addLog(room, `سرق ${actor.name} ${amount} عملة من ${target.name}.`);
    } else if (type === 'coup' && target) {
        if (actor.coins < 7) return;
        actor.coins -= 7;
        addLog(room, `نفذ ${actor.name} انقلاباً ضد ${target.name}.`);
        loseInfluence(room, target.id, `نفذ ${actor.name} انقلاباً ضدك!`);
        if (room.phase === 'LOSE_INFLUENCE') return;
    } else if (type === 'assassinate' && target) {
        if (actor.coins < 3) return;
        actor.coins -= 3;
        addLog(room, `اغتال ${actor.name} نفوذاً لدى ${target.name}.`);
        loseInfluence(room, target.id, `تم اغتيالك بواسطة ${actor.name}!`);
        if (room.phase === 'LOSE_INFLUENCE') return;
    } else if (type === 'exchange') {
        const keepCount = actor.cards.filter(card => !card.revealed).length;
        const drawn = [room.deck.pop(), room.deck.pop()].filter(Boolean);
        const activeIndexes = actor.cards.map((card, index) => card.revealed ? -1 : index).filter(index => index >= 0);
        activeIndexes.forEach((cardIndex, index) => {
            if (drawn[index]) {
                room.deck.push(actor.cards[cardIndex].char);
                actor.cards[cardIndex].char = drawn[index];
            }
        });
        shuffle(room.deck);
        addLog(room, `بدّل ${actor.name} نفوذه مع البلاط.`);
    }
    nextTurn(room);
}

async function handleApi(req, res) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});

    if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, rooms: rooms.size });
    }

    if (req.method === 'POST' && url.pathname === '/api/create') {
        const body = await readJson(req);
        const name = String(body.name || '').trim().slice(0, 20);
        if (!name) return sendJson(res, 400, { error: 'الاسم مطلوب' });
        const code = createCode();
        const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
        const room = {
            code, hostId: id, started: false, deck: [], players: [],
            turnIndex: 0, phase: 'LOBBY', pendingInfluence: null, log: ['تم إنشاء الغرفة'], winnerId: null
        };
        room.players.push({ id, name, coins: 2, cards: [], eliminated: false });
        rooms.set(code, room);
        return sendJson(res, 200, { roomCode: code, playerId: id });
    }

    if (req.method === 'POST' && url.pathname === '/api/join') {
        const body = await readJson(req);
        const room = findRoom(body.roomCode);
        if (!room) return sendJson(res, 404, { error: 'كود الغرفة غير صحيح' });
        if (room.started) return sendJson(res, 400, { error: 'الجولة بدأت بالفعل' });
        if (room.players.length >= 8) return sendJson(res, 400, { error: 'الغرفة ممتلئة' });
        const name = String(body.name || '').trim().slice(0, 20);
        if (!name) return sendJson(res, 400, { error: 'الاسم مطلوب' });
        const id = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
        room.players.push({ id, name, coins: 2, cards: [], eliminated: false });
        addLog(room, `انضم ${name} إلى الغرفة.`);
        return sendJson(res, 200, { roomCode: room.code, playerId: id });
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
        const room = findRoom(url.searchParams.get('room'));
        const playerId = url.searchParams.get('player');
        if (!room || !room.players.some(player => player.id === playerId)) {
            return sendJson(res, 404, { error: 'الغرفة أو الجلسة غير موجودة' });
        }
        return sendJson(res, 200, { room: stateFor(room, playerId) });
    }

    if (req.method === 'POST' && url.pathname === '/api/start') {
        const body = await readJson(req);
        const room = findRoom(body.roomCode);
        if (!room) return sendJson(res, 404, { error: 'الغرفة غير موجودة' });
        if (room.hostId !== body.playerId) return sendJson(res, 403, { error: 'فقط المضيف يبدأ الجولة' });
        if (room.started) return sendJson(res, 400, { error: 'الجولة بدأت بالفعل' });
        if (room.players.length < 2) return sendJson(res, 400, { error: 'يلزم لاعبان على الأقل' });
        room.deck = createDeck();
        room.players.forEach(player => {
            player.cards = [
                { char: room.deck.pop(), revealed: false },
                { char: room.deck.pop(), revealed: false }
            ];
        });
        room.started = true;
        room.turnIndex = 0;
        room.phase = 'PLAYER_TURN';
        room.log = ['بدأت الجولة!'];
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
        const body = await readJson(req);
        const room = findRoom(body.roomCode);
        if (!room || room.phase !== 'PLAYER_TURN') return sendJson(res, 400, { error: 'ليس دورك الآن' });
        if (room.players[room.turnIndex]?.id !== body.playerId) return sendJson(res, 403, { error: 'ليس دورك الآن' });
        const type = String(body.type || '');
        const costs = { coup: 7, assassinate: 3 };
        const targets = ['coup', 'assassinate', 'steal'];
        const actor = room.players[room.turnIndex];
        if (actor.coins >= 10 && type !== 'coup') return sendJson(res, 400, { error: 'الانقلاب إجباري عند 10 عملات' });
        if (costs[type] && actor.coins < costs[type]) return sendJson(res, 400, { error: 'ليس لديك عملات كافية' });
        let targetId = body.targetId || null;
        if (targets.includes(type)) {
            const target = room.players.find(player => player.id === targetId && !player.eliminated && player.id !== actor.id);
            if (!target) return sendJson(res, 400, { error: 'اختر هدفاً صحيحاً' });
            targetId = target.id;
        }
        if (!['income', 'foreign_aid', 'tax', 'steal', 'coup', 'assassinate', 'exchange'].includes(type)) {
            return sendJson(res, 400, { error: 'حركة غير صحيحة' });
        }
        resolveAction(room, actor.id, type, targetId);
        return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/lose') {
        const body = await readJson(req);
        const room = findRoom(body.roomCode);
        if (!room || room.phase !== 'LOSE_INFLUENCE' || !room.pendingInfluence) {
            return sendJson(res, 400, { error: 'لا يوجد نفوذ مطلوب كشفه' });
        }
        if (room.pendingInfluence.playerId !== body.playerId) return sendJson(res, 403, { error: 'ليس دورك للكشف' });
        const player = room.players.find(item => item.id === body.playerId);
        const card = player.cards[Number(body.cardIndex)];
        if (!card || card.revealed) return sendJson(res, 400, { error: 'بطاقة غير صالحة' });
        card.revealed = true;
        player.eliminated = player.cards.every(item => item.revealed);
        addLog(room, `كشف ${player.name} نفوذاً وخسر بطاقته.`);
        if (player.eliminated) addLog(room, `تم إقصاء ${player.name}.`);
        nextTurn(room);
        return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { error: 'المسار غير موجود' });
}

const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/api/')) {
        try { await handleApi(req, res); }
        catch (error) {
            console.error(error);
            sendJson(res, 500, { error: 'حدث خطأ في الخادم' });
        }
        return;
    }
    let requested = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    if (requested === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
        return;
    }
    res.writeHead(404);
    res.end('Not Found');
});

server.listen(PORT, () => console.log(`Coup multiplayer server listening on port ${PORT}`));
