const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/index.html') {
        fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
            if (err) {
                res.writeHead(500);
                res.end('Error loading index.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(data);
        });
    } else {
        res.writeHead(404);
        res.end('Not found');
    }
});

const wss = new WebSocket.Server({ server });

const rooms = new Map();
const players = new Map();
const turnTimers = new Map();

// Game constants
const STARTING_MONEY = 1500;
const playerColors = ["#e74c3c", "#3498db", "#2ecc71", "#f39c12"];
const playerTokens = ["🚗", "🎩", "🐕", "👢"];

function generateRoomCode() {
    return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function createRoom(hostId, hostName, maxPlayers, freeParkingRule) {
    const roomCode = generateRoomCode();
    const room = {
        code: roomCode,
        hostId: hostId,
        maxPlayers: maxPlayers,
        freeParkingRule: freeParkingRule,
        players: [{
            id: hostId,
            name: hostName,
            color: playerColors[0],
            token: playerTokens[0],
            money: STARTING_MONEY,
            position: 0,
            properties: [],
            inJail: false,
            jailTurns: 0,
            jailCards: 0,
            bankrupt: false,
            connected: true
        }],
        gameState: 'waiting', // waiting, playing, ended
        currentPlayerIndex: 0,
        propertyData: {},
        freeParkingPot: freeParkingRule ? 500 : 0,
        housesAvailable: 32,
        hotelsAvailable: 12,
        lastRoll: [0, 0],
        doublesCount: 0,
        gameLog: [],
        auctionState: null,
        pendingTrade: null,
        turnPhase: 'roll' // roll, action, auction, trade
    };
    rooms.set(roomCode, room);
    return room;
}

function broadcast(room, message, excludeId = null) {
    room.players.forEach(player => {
        const ws = players.get(player.id);
        if (ws && ws.readyState === WebSocket.OPEN && player.id !== excludeId) {
            ws.send(JSON.stringify(message));
        }
    });
}

function sendToPlayer(playerId, message) {
    const ws = players.get(playerId);
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message));
    }
}

const TURN_TIME_LIMIT = 30; // seconds
const AUCTION_TIME_LIMIT = 15; // seconds per bid
const TRADE_TIME_LIMIT = 20; // seconds to respond to trade

function startTurnTimer(room) {
    clearTurnTimer(room);
    
    room.turnTimeRemaining = TURN_TIME_LIMIT;
    room.turnStartTime = Date.now();
    room.timerType = 'turn';
    
    const timerId = setInterval(() => {
        if (room.gameState !== 'playing') {
            return;
        }
        
        // Handle different timer types
        if (room.auctionState) {
            room.turnTimeRemaining = Math.max(0, AUCTION_TIME_LIMIT - Math.floor((Date.now() - room.auctionState.bidStartTime) / 1000));
            room.timerType = 'auction';
        } else if (room.pendingTrade) {
            room.turnTimeRemaining = Math.max(0, TRADE_TIME_LIMIT - Math.floor((Date.now() - room.pendingTrade.startTime) / 1000));
            room.timerType = 'trade';
        } else {
            room.turnTimeRemaining = Math.max(0, TURN_TIME_LIMIT - Math.floor((Date.now() - room.turnStartTime) / 1000));
            room.timerType = 'turn';
        }
        
        // Broadcast timer update every second
        broadcastTimerUpdate(room);
        
        if (room.turnTimeRemaining <= 0) {
            if (room.auctionState) {
                handleAuctionTimeout(room);
            } else if (room.pendingTrade) {
                handleTradeTimeout(room);
            } else {
                handleTurnTimeout(room);
            }
        }
    }, 1000);
    
    turnTimers.set(room.code, timerId);
}

function broadcastTimerUpdate(room) {
    const timerData = {
        type: 'timerUpdate',
        timeRemaining: room.turnTimeRemaining,
        timerType: room.timerType,
        maxTime: room.timerType === 'auction' ? AUCTION_TIME_LIMIT : 
                 room.timerType === 'trade' ? TRADE_TIME_LIMIT : TURN_TIME_LIMIT
    };
    broadcast(room, timerData);
}

function clearTurnTimer(room) {
    const timerId = turnTimers.get(room.code);
    if (timerId) {
        clearInterval(timerId);
        turnTimers.delete(room.code);
    }
}

function handleTurnTimeout(room) {
    const currentPlayer = room.players[room.currentPlayerIndex];
    
    if (room.turnPhase === 'roll') {
        // Didn't roll in time - ELIMINATED
        addLog(room, `⏰ ${currentPlayer.name} didn't roll in time - ELIMINATED!`, 'jail');
        eliminatePlayer(room, currentPlayer);
    } else if (room.turnPhase === 'action') {
        // Didn't buy/auction in time - property goes to auction
        const prop = properties[currentPlayer.position];
        const isOwnable = prop.type === 'property' || prop.type === 'railroad' || prop.type === 'utility';
        const isUnowned = isOwnable && !room.propertyData[prop.id];
        
        if (isUnowned) {
            addLog(room, `⏰ ${currentPlayer.name} didn't decide in time - ${prop.name} goes to auction!`, 'property');
            startAuction(room, prop.id);
        } else {
            // Nothing to buy, just end turn
            addLog(room, `⏰ ${currentPlayer.name} ran out of time - turn ended`, 'turn');
            moveToNextPlayer(room);
        }
    }
    sendGameState(room);
}

function handleAuctionTimeout(room) {
    const auction = room.auctionState;
    const currentBidderId = auction.activeBidders[auction.currentBidderIndex];
    const currentBidder = room.players.find(p => p.id === currentBidderId);
    
    addLog(room, `⏰ ${currentBidder.name} took too long to bid - removed from auction`, 'property');
    
    // Remove from auction only (NOT eliminated from game)
    auction.activeBidders.splice(auction.currentBidderIndex, 1);
    
    if (auction.currentBidderIndex >= auction.activeBidders.length) {
        auction.currentBidderIndex = 0;
    }
    
    // Reset timer for next bidder
    auction.bidStartTime = Date.now();
    
    // Continue auction with remaining bidders
    checkAuctionEnd(room);
    sendGameState(room);
}

function handleTradeTimeout(room) {
    const trade = room.pendingTrade;
    const toPlayer = room.players.find(p => p.id === trade.to);
    
    addLog(room, `⏰ ${toPlayer.name} didn't respond in time - trade declined`, 'property');
    
    room.pendingTrade = null;
    
    // Reset turn timer for current player
    room.turnStartTime = Date.now();
    sendGameState(room);
}

function eliminatePlayer(room, player) {
    player.bankrupt = true;
    addLog(room, `💀 ${player.name} has been ELIMINATED!`, 'jail');
    
    // Return all properties to bank (fresh/unowned - can be bought again)
    player.properties.forEach(propId => {
        delete room.propertyData[propId];
        addLog(room, `📋 ${properties[propId].name} is now available`, 'property');
    });
    player.properties = [];
    player.money = 0;
    
    // If they were in an auction, remove them
    if (room.auctionState) {
        const auction = room.auctionState;
        const bidderIndex = auction.activeBidders.indexOf(player.id);
        if (bidderIndex !== -1) {
            auction.activeBidders.splice(bidderIndex, 1);
            if (auction.currentBidderIndex >= auction.activeBidders.length) {
                auction.currentBidderIndex = 0;
            }
            // If they were the highest bidder, reset
            if (auction.currentBidder === player.id) {
                auction.currentBidder = null;
                auction.currentBid = 0;
            }
            checkAuctionEnd(room);
        }
    }
    
    // If there was a pending trade involving them, cancel it
    if (room.pendingTrade) {
        if (room.pendingTrade.from === player.id || room.pendingTrade.to === player.id) {
            addLog(room, `❌ Trade cancelled - player eliminated`, 'jail');
            room.pendingTrade = null;
        }
    }
    
    // Check for winner
    const activePlayers = room.players.filter(p => !p.bankrupt);
    if (activePlayers.length === 1) {
        room.gameState = 'ended';
        clearTurnTimer(room);
        addLog(room, `🏆 ${activePlayers[0].name} WINS THE GAME!`, 'turn');
    } else if (activePlayers.length === 0) {
        room.gameState = 'ended';
        clearTurnTimer(room);
        addLog(room, `🎮 Game Over - No players remaining`, 'turn');
    } else {
        // If eliminated player was current, move to next
        const currentPlayer = room.players[room.currentPlayerIndex];
        if (currentPlayer.bankrupt) {
            moveToNextPlayer(room);
        }
    }
}

function moveToNextPlayer(room) {
    room.doublesCount = 0;
    do {
        room.currentPlayerIndex = (room.currentPlayerIndex + 1) % room.players.length;
    } while (room.players[room.currentPlayerIndex].bankrupt && 
             room.players.some(p => !p.bankrupt));
    
    const nextPlayer = room.players[room.currentPlayerIndex];
    if (!nextPlayer.bankrupt) {
        room.turnPhase = 'roll';
        room.turnStartTime = Date.now();
        addLog(room, `${nextPlayer.token} ${nextPlayer.name}'s turn (${TURN_TIME_LIMIT}s)`, 'turn');
    }
}

function sendGameState(room) {
    const timeRemaining = room.turnTimeRemaining || TURN_TIME_LIMIT;
    
    const state = {
        type: 'gameState',
        room: {
            code: room.code,
            hostId: room.hostId,
            maxPlayers: room.maxPlayers,
            freeParkingRule: room.freeParkingRule,
            players: room.players,
            gameState: room.gameState,
            currentPlayerIndex: room.currentPlayerIndex,
            propertyData: room.propertyData,
            freeParkingPot: room.freeParkingPot,
            housesAvailable: room.housesAvailable,
            hotelsAvailable: room.hotelsAvailable,
            lastRoll: room.lastRoll,
            doublesCount: room.doublesCount,
            gameLog: room.gameLog.slice(-50),
            auctionState: room.auctionState,
            pendingTrade: room.pendingTrade,
            turnPhase: room.turnPhase,
            turnTimeRemaining: timeRemaining
        }
    };
    broadcast(room, state);
}

function addLog(room, message, type = 'normal') {
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    room.gameLog.push({ message, type, timestamp });
    if (room.gameLog.length > 100) room.gameLog.shift();
}

wss.on('connection', (ws) => {
    const playerId = uuidv4();
    players.set(playerId, ws);
    
    ws.send(JSON.stringify({ type: 'connected', playerId }));
    
    ws.on('message', (data) => {
        try {
            const message = JSON.parse(data);
            handleMessage(ws, playerId, message);
        } catch (e) {
            console.error('Error parsing message:', e);
        }
    });
    
    ws.on('close', () => {
        handleDisconnect(playerId);
        players.delete(playerId);
    });
});

function handleMessage(ws, playerId, message) {
    switch (message.type) {
        case 'createRoom':
            handleCreateRoom(playerId, message);
            break;
        case 'joinRoom':
            handleJoinRoom(playerId, message);
            break;
        case 'startGame':
            handleStartGame(playerId, message);
            break;
        case 'rollDice':
            handleRollDice(playerId);
            break;
        case 'buyProperty':
            handleBuyProperty(playerId);
            break;
        case 'startAuction':
            handleStartAuction(playerId);
            break;
        case 'placeBid':
            handlePlaceBid(playerId, message);
            break;
        case 'passBid':
            handlePassBid(playerId);
            break;
        case 'endTurn':
            handleEndTurn(playerId);
            break;
        case 'payJailFine':
            handlePayJailFine(playerId);
            break;
        case 'useJailCard':
            handleUseJailCard(playerId);
            break;
        case 'buildHouse':
            handleBuildHouse(playerId, message);
            break;
        case 'sellHouse':
            handleSellHouse(playerId, message);
            break;
        case 'mortgageProperty':
            handleMortgageProperty(playerId, message);
            break;
        case 'unmortgageProperty':
            handleUnmortgageProperty(playerId, message);
            break;
        case 'proposeTrade':
            handleProposeTrade(playerId, message);
            break;
        case 'acceptTrade':
            handleAcceptTrade(playerId);
            break;
        case 'declineTrade':
            handleDeclineTrade(playerId);
            break;
        case 'closeCard':
            handleCloseCard(playerId);
            break;
        case 'chat':
            handleChat(playerId, message);
            break;
    }
}

function handleCreateRoom(playerId, message) {
    const room = createRoom(playerId, message.playerName, message.maxPlayers || 4, message.freeParkingRule !== false);
    sendToPlayer(playerId, {
        type: 'roomCreated',
        roomCode: room.code,
        playerId: playerId
    });
    sendGameState(room);
}

function handleJoinRoom(playerId, message) {
    const room = rooms.get(message.roomCode.toUpperCase());
    
    if (!room) {
        sendToPlayer(playerId, { type: 'error', message: 'Room not found' });
        return;
    }
    
    if (room.gameState !== 'waiting') {
        sendToPlayer(playerId, { type: 'error', message: 'Game already in progress' });
        return;
    }
    
    if (room.players.length >= room.maxPlayers) {
        sendToPlayer(playerId, { type: 'error', message: 'Room is full' });
        return;
    }
    
    const playerIndex = room.players.length;
    room.players.push({
        id: playerId,
        name: message.playerName,
        color: playerColors[playerIndex],
        token: playerTokens[playerIndex],
        money: STARTING_MONEY,
        position: 0,
        properties: [],
        inJail: false,
        jailTurns: 0,
        jailCards: 0,
        bankrupt: false,
        connected: true
    });
    
    addLog(room, `${message.playerName} joined the room`, 'turn');
    
    sendToPlayer(playerId, {
        type: 'roomJoined',
        roomCode: room.code,
        playerId: playerId
    });
    
    sendGameState(room);
}

function handleStartGame(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room || room.hostId !== playerId) return;
    
    if (room.players.length < 2) {
        sendToPlayer(playerId, { type: 'error', message: 'Need at least 2 players' });
        return;
    }
    
    room.gameState = 'playing';
    room.currentPlayerIndex = 0;
    room.turnPhase = 'roll';
    
    addLog(room, `🎮 Game started with ${room.players.length} players!`, 'turn');
    addLog(room, `${room.players[0].token} ${room.players[0].name}'s turn (30s)`, 'turn');
    
    startTurnTimer(room);
    sendGameState(room);
}

function handleRollDice(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room || room.gameState !== 'playing') return;
    
    const currentPlayer = room.players[room.currentPlayerIndex];
    if (currentPlayer.id !== playerId || room.turnPhase !== 'roll') return;
    
    const dice1 = Math.floor(Math.random() * 6) + 1;
    const dice2 = Math.floor(Math.random() * 6) + 1;
    room.lastRoll = [dice1, dice2];
    const isDoubles = dice1 === dice2;
    
    addLog(room, `🎲 ${currentPlayer.name} rolled ${dice1} + ${dice2} = ${dice1 + dice2}${isDoubles ? ' (DOUBLES!)' : ''}`, 'normal');
    
    if (currentPlayer.inJail) {
        handleJailRoll(room, currentPlayer, isDoubles);
    } else {
        if (isDoubles) {
            room.doublesCount++;
            if (room.doublesCount >= 3) {
                addLog(room, `🚔 Three doubles in a row! ${currentPlayer.name} goes to Jail!`, 'jail');
                sendToJail(room, currentPlayer);
                endTurn(room);
                return;
            }
        }
        movePlayer(room, currentPlayer, dice1 + dice2);
    }
    
    sendGameState(room);
}

function handleJailRoll(room, player, isDoubles) {
    if (isDoubles) {
        player.inJail = false;
        player.jailTurns = 0;
        addLog(room, `🎉 ${player.name} rolled doubles and is free from jail!`, 'jail');
        movePlayer(room, player, room.lastRoll[0] + room.lastRoll[1]);
    } else {
        player.jailTurns++;
        if (player.jailTurns >= 3) {
            player.money -= 50;
            player.inJail = false;
            player.jailTurns = 0;
            addLog(room, `${player.name} paid $50 to get out of jail after 3 turns`, 'money');
            movePlayer(room, player, room.lastRoll[0] + room.lastRoll[1]);
        } else {
            addLog(room, `${player.name} is still in jail. Turn ${player.jailTurns}/3`, 'jail');
            endTurn(room);
        }
    }
}

function movePlayer(room, player, spaces) {
    const oldPos = player.position;
    player.position = (player.position + spaces + 40) % 40;
    
    if (spaces > 0 && player.position < oldPos) {
        player.money += 200;
        addLog(room, `${player.name} passed GO and collected $200`, 'money');
    }
    
    handleLanding(room, player);
}

function moveToSpace(room, player, position, collectGo = true) {
    const oldPos = player.position;
    player.position = position;
    
    if (collectGo && position < oldPos && position !== 10) {
        player.money += 200;
        addLog(room, `${player.name} passed GO and collected $200`, 'money');
    }
    
    handleLanding(room, player);
}

function sendToJail(room, player) {
    player.position = 10;
    player.inJail = true;
    player.jailTurns = 0;
    room.doublesCount = 0;
    addLog(room, `🚔 ${player.name} was sent to Jail!`, 'jail');
}

function handleLanding(room, player) {
    const prop = properties[player.position];
    room.turnPhase = 'action';
    
    addLog(room, `📍 ${player.name} landed on ${prop.name}`, 'normal');
    
    switch (prop.type) {
        case 'property':
        case 'railroad':
        case 'utility':
            handlePropertyLanding(room, player, prop);
            break;
        case 'tax':
            payToFreeParking(room, player, prop.amount);
            addLog(room, `${player.name} paid $${prop.amount} in taxes`, 'money');
            break;
        case 'chance':
            drawCard(room, player, 'chance');
            break;
        case 'chest':
            drawCard(room, player, 'chest');
            break;
        case 'corner':
            handleCornerLanding(room, player, prop);
            break;
    }
    
    checkBankruptcy(room, player);
}

function handlePropertyLanding(room, player, prop) {
    const data = room.propertyData[prop.id];
    const owner = data ? room.players.find(p => p.properties.includes(prop.id)) : null;
    
    if (!owner) {
        if (player.money >= prop.price) {
            room.turnPhase = 'action';
            // Player can choose to buy or auction
        } else {
            startAuction(room, prop.id);
        }
    } else if (owner.id !== player.id) {
        if (data.mortgaged) {
            addLog(room, `${prop.name} is mortgaged - no rent owed`, 'property');
        } else {
            const rent = calculateRent(room, prop, owner);
            player.money -= rent;
            owner.money += rent;
            addLog(room, `💸 ${player.name} paid $${rent} rent to ${owner.name}`, 'money');
        }
    }
}

function handleCornerLanding(room, player, prop) {
    if (prop.id === 30) {
        sendToJail(room, player);
    } else if (prop.id === 20) {
        if (room.freeParkingRule && room.freeParkingPot > 0) {
            player.money += room.freeParkingPot;
            addLog(room, `💰 ${player.name} collected $${room.freeParkingPot} from Free Parking!`, 'money');
            room.freeParkingPot = 0;
        }
    }
}

function calculateRent(room, prop, owner) {
    const data = room.propertyData[prop.id];
    
    if (prop.type === 'railroad') {
        const railroads = owner.properties.filter(id => properties[id].type === 'railroad').length;
        return prop.rent[railroads - 1];
    }
    
    if (prop.type === 'utility') {
        const utilities = owner.properties.filter(id => properties[id].type === 'utility').length;
        return (utilities === 2 ? 10 : 4) * (room.lastRoll[0] + room.lastRoll[1]);
    }
    
    const houses = data?.houses || 0;
    let rent = prop.rent[houses];
    
    if (houses === 0 && hasMonopoly(owner, prop.colorGroup)) {
        rent *= 2;
    }
    
    return rent;
}

function hasMonopoly(player, colorGroup) {
    if (!colorGroup) return false;
    const groupProps = colorGroups[colorGroup];
    return groupProps.every(id => player.properties.includes(id));
}

function payToFreeParking(room, player, amount) {
    player.money -= amount;
    if (room.freeParkingRule) {
        room.freeParkingPot += amount;
    }
}

function drawCard(room, player, type) {
    const cards = type === 'chance' ? chanceCards : chestCards;
    const card = cards[Math.floor(Math.random() * cards.length)];
    
    addLog(room, `🎴 ${player.name} drew: "${card.text}"`, 'card');
    
    // Execute card action
    executeCardAction(room, player, card);
    
    broadcast(room, {
        type: 'showCard',
        cardType: type,
        cardText: card.text
    });
}

function executeCardAction(room, player, card) {
    if (card.money) {
        player.money += card.money;
    }
    if (card.payMoney) {
        payToFreeParking(room, player, card.payMoney);
    }
    if (card.moveTo !== undefined) {
        moveToSpace(room, player, card.moveTo, card.collectGo !== false);
    }
    if (card.moveBack) {
        player.position = (player.position - card.moveBack + 40) % 40;
        handleLanding(room, player);
    }
    if (card.goToJail) {
        sendToJail(room, player);
    }
    if (card.jailCard) {
        player.jailCards++;
    }
    if (card.repairs) {
        let total = 0;
        player.properties.forEach(propId => {
            const houses = room.propertyData[propId]?.houses || 0;
            if (houses === 5) total += card.repairs.hotel;
            else total += houses * card.repairs.house;
        });
        payToFreeParking(room, player, total);
        addLog(room, `${player.name} paid $${total} for repairs`, 'money');
    }
    if (card.payEach) {
        room.players.forEach(p => {
            if (p.id !== player.id && !p.bankrupt) {
                player.money -= card.payEach;
                p.money += card.payEach;
            }
        });
    }
    if (card.collectEach) {
        room.players.forEach(p => {
            if (p.id !== player.id && !p.bankrupt) {
                p.money -= card.collectEach;
                player.money += card.collectEach;
            }
        });
    }
    if (card.nearestUtility) {
        const pos = player.position;
        const nearest = (pos < 12 || pos >= 28) ? 12 : 28;
        moveToSpace(room, player, nearest, true);
    }
    if (card.nearestRailroad) {
        const pos = player.position;
        let nearest;
        if (pos < 5 || pos >= 35) nearest = 5;
        else if (pos < 15) nearest = 15;
        else if (pos < 25) nearest = 25;
        else nearest = 35;
        moveToSpace(room, player, nearest, true);
    }
}

function handleBuyProperty(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player || room.players[room.currentPlayerIndex].id !== playerId) return;
    
    const prop = properties[player.position];
    if (prop.type !== 'property' && prop.type !== 'railroad' && prop.type !== 'utility') return;
    if (room.propertyData[prop.id]) return; // Already owned
    if (player.money < prop.price) return;
    
    player.money -= prop.price;
    player.properties.push(prop.id);
    room.propertyData[prop.id] = { houses: 0, mortgaged: false };
    
    addLog(room, `🏠 ${player.name} bought ${prop.name} for $${prop.price}`, 'property');
    
    endTurn(room);
    sendGameState(room);
}

function handleStartAuction(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player || room.players[room.currentPlayerIndex].id !== playerId) return;
    
    const prop = properties[player.position];
    startAuction(room, prop.id);
    sendGameState(room);
}

function startAuction(room, propertyId) {
    room.auctionState = {
        propertyId: propertyId,
        currentBid: 0,
        currentBidder: null,
        activeBidders: room.players.filter(p => !p.bankrupt).map(p => p.id),
        currentBidderIndex: 0,
        bidStartTime: Date.now()
    };
    room.turnPhase = 'auction';
    addLog(room, `🔨 Auction started for ${properties[propertyId].name} (${AUCTION_TIME_LIMIT}s per bid)`, 'property');
}

function handlePlaceBid(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room || !room.auctionState) return;
    
    const auction = room.auctionState;
    if (auction.activeBidders[auction.currentBidderIndex] !== playerId) return;
    
    const player = room.players.find(p => p.id === playerId);
    const amount = message.amount;
    
    if (amount <= auction.currentBid || amount > player.money) return;
    
    auction.currentBid = amount;
    auction.currentBidder = playerId;
    addLog(room, `💰 ${player.name} bid $${amount}`, 'money');
    
    nextBidder(room);
    sendGameState(room);
}

function handlePassBid(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room || !room.auctionState) return;
    
    const auction = room.auctionState;
    if (auction.activeBidders[auction.currentBidderIndex] !== playerId) return;
    
    const player = room.players.find(p => p.id === playerId);
    addLog(room, `${player.name} passed`, 'normal');
    
    auction.activeBidders.splice(auction.currentBidderIndex, 1);
    if (auction.currentBidderIndex >= auction.activeBidders.length) {
        auction.currentBidderIndex = 0;
    }
    
    checkAuctionEnd(room);
    sendGameState(room);
}

function nextBidder(room) {
    const auction = room.auctionState;
    auction.currentBidderIndex = (auction.currentBidderIndex + 1) % auction.activeBidders.length;
    auction.bidStartTime = Date.now(); // Reset timer for next bidder
    
    checkAuctionEnd(room);
}

function checkAuctionEnd(room) {
    const auction = room.auctionState;
    if (!auction) return;
    
    // Check if auction should end
    if (auction.activeBidders.length <= 1 && auction.currentBidder !== null) {
        // Auction won
        const winner = room.players.find(p => p.id === auction.currentBidder);
        if (winner && !winner.bankrupt) {
            winner.money -= auction.currentBid;
            winner.properties.push(auction.propertyId);
            room.propertyData[auction.propertyId] = { houses: 0, mortgaged: false };
            addLog(room, `🎉 ${winner.name} won ${properties[auction.propertyId].name} for $${auction.currentBid}!`, 'property');
        }
        
        room.auctionState = null;
        room.turnPhase = 'action';
        room.turnStartTime = Date.now();
        endTurn(room);
    } else if (auction.activeBidders.length === 0) {
        addLog(room, `No one bid on ${properties[auction.propertyId].name}`, 'normal');
        room.auctionState = null;
        room.turnPhase = 'action';
        room.turnStartTime = Date.now();
        endTurn(room);
    } else if (auction.activeBidders[auction.currentBidderIndex] === auction.currentBidder) {
        // Back to highest bidder - they win
        const winner = room.players.find(p => p.id === auction.currentBidder);
        if (winner && !winner.bankrupt) {
            winner.money -= auction.currentBid;
            winner.properties.push(auction.propertyId);
            room.propertyData[auction.propertyId] = { houses: 0, mortgaged: false };
            addLog(room, `🎉 ${winner.name} won ${properties[auction.propertyId].name} for $${auction.currentBid}!`, 'property');
        }
        
        room.auctionState = null;
        room.turnPhase = 'action';
        room.turnStartTime = Date.now();
        endTurn(room);
    }
}

function handleEndTurn(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    if (room.players[room.currentPlayerIndex].id !== playerId) return;
    
    endTurn(room);
    sendGameState(room);
}

function endTurn(room) {
    const current = room.players[room.currentPlayerIndex];
    
    if (current.bankrupt) {
        moveToNextPlayer(room);
        return;
    }
    
    if (room.lastRoll[0] === room.lastRoll[1] && !current.inJail && room.doublesCount > 0) {
        addLog(room, `🎲 ${current.name} rolled doubles - roll again!`, 'turn');
        room.turnPhase = 'roll';
        room.turnStartTime = Date.now();
    } else {
        moveToNextPlayer(room);
    }
}

function handlePayJailFine(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player || room.players[room.currentPlayerIndex].id !== playerId) return;
    if (!player.inJail || player.money < 50) return;
    
    player.money -= 50;
    room.freeParkingPot += room.freeParkingRule ? 50 : 0;
    player.inJail = false;
    player.jailTurns = 0;
    
    addLog(room, `${player.name} paid $50 fine and is free from jail`, 'money');
    sendGameState(room);
}

function handleUseJailCard(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player || room.players[room.currentPlayerIndex].id !== playerId) return;
    if (!player.inJail || player.jailCards <= 0) return;
    
    player.jailCards--;
    player.inJail = false;
    player.jailTurns = 0;
    
    addLog(room, `${player.name} used a Get Out of Jail Free card`, 'card');
    sendGameState(room);
}

function handleBuildHouse(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    const propId = message.propertyId;
    const prop = properties[propId];
    if (!prop || !player.properties.includes(propId)) return;
    
    const data = room.propertyData[propId];
    if (!data || data.mortgaged || data.houses >= 5) return;
    if (!hasMonopoly(player, prop.colorGroup)) return;
    if (player.money < prop.houseCost) return;
    
    if (data.houses === 4) {
        if (room.hotelsAvailable > 0) {
            room.housesAvailable += 4;
            room.hotelsAvailable--;
            data.houses = 5;
            player.money -= prop.houseCost;
            addLog(room, `🏨 ${player.name} built a hotel on ${prop.name}`, 'property');
        }
    } else {
        if (room.housesAvailable > 0) {
            room.housesAvailable--;
            data.houses++;
            player.money -= prop.houseCost;
            addLog(room, `🏠 ${player.name} built a house on ${prop.name}`, 'property');
        }
    }
    
    sendGameState(room);
}

function handleSellHouse(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    const propId = message.propertyId;
    const prop = properties[propId];
    if (!prop || !player.properties.includes(propId)) return;
    
    const data = room.propertyData[propId];
    if (!data || data.houses <= 0) return;
    
    if (data.houses === 5) {
        room.hotelsAvailable++;
        room.housesAvailable -= 4;
        data.houses = 4;
    } else {
        room.housesAvailable++;
        data.houses--;
    }
    
    player.money += Math.floor(prop.houseCost / 2);
    addLog(room, `${player.name} sold a house on ${prop.name}`, 'money');
    
    sendGameState(room);
}

function handleMortgageProperty(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    const propId = message.propertyId;
    const prop = properties[propId];
    if (!prop || !player.properties.includes(propId)) return;
    
    const data = room.propertyData[propId];
    if (!data || data.mortgaged || data.houses > 0) return;
    
    data.mortgaged = true;
    player.money += Math.floor(prop.price / 2);
    addLog(room, `📜 ${player.name} mortgaged ${prop.name} for $${Math.floor(prop.price / 2)}`, 'property');
    
    sendGameState(room);
}

function handleUnmortgageProperty(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    const propId = message.propertyId;
    const prop = properties[propId];
    if (!prop || !player.properties.includes(propId)) return;
    
    const data = room.propertyData[propId];
    if (!data || !data.mortgaged) return;
    
    const cost = Math.floor(prop.price / 2 * 1.1);
    if (player.money < cost) return;
    
    data.mortgaged = false;
    player.money -= cost;
    addLog(room, `${player.name} unmortgaged ${prop.name} for $${cost}`, 'property');
    
    sendGameState(room);
}

function handleProposeTrade(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    // Only allow trading during your own turn
    const currentPlayer = room.players[room.currentPlayerIndex];
    if (currentPlayer.id !== playerId) {
        sendToPlayer(playerId, { type: 'error', message: 'You can only trade during your turn!' });
        return;
    }
    
    const fromPlayer = room.players.find(p => p.id === playerId);
    const toPlayer = room.players.find(p => p.id === message.toPlayerId);
    if (!fromPlayer || !toPlayer || toPlayer.bankrupt) return;
    
    room.pendingTrade = {
        from: fromPlayer.id,
        to: toPlayer.id,
        offerMoney: message.offerMoney || 0,
        requestMoney: message.requestMoney || 0,
        offerProps: message.offerProps || [],
        requestProps: message.requestProps || [],
        startTime: Date.now()
    };
    
    addLog(room, `🔄 ${fromPlayer.name} proposed a trade to ${toPlayer.name} (${TRADE_TIME_LIMIT}s to respond)`, 'property');
    
    sendGameState(room);
}

function handleAcceptTrade(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room || !room.pendingTrade) return;
    
    const trade = room.pendingTrade;
    if (trade.to !== playerId) return;
    
    const fromPlayer = room.players.find(p => p.id === trade.from);
    const toPlayer = room.players.find(p => p.id === trade.to);
    
    // Execute trade
    fromPlayer.money -= trade.offerMoney;
    fromPlayer.money += trade.requestMoney;
    toPlayer.money += trade.offerMoney;
    toPlayer.money -= trade.requestMoney;
    
    trade.offerProps.forEach(propId => {
        fromPlayer.properties = fromPlayer.properties.filter(id => id !== propId);
        toPlayer.properties.push(propId);
    });
    
    trade.requestProps.forEach(propId => {
        toPlayer.properties = toPlayer.properties.filter(id => id !== propId);
        fromPlayer.properties.push(propId);
    });
    
    addLog(room, `✅ Trade completed between ${fromPlayer.name} and ${toPlayer.name}!`, 'money');
    
    room.pendingTrade = null;
    room.turnStartTime = Date.now(); // Reset turn timer
    sendGameState(room);
}

function handleDeclineTrade(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room || !room.pendingTrade) return;
    
    const trade = room.pendingTrade;
    if (trade.to !== playerId) return;
    
    const toPlayer = room.players.find(p => p.id === trade.to);
    addLog(room, `❌ ${toPlayer.name} declined the trade`, 'jail');
    
    room.pendingTrade = null;
    room.turnStartTime = Date.now(); // Reset turn timer
    sendGameState(room);
}

function handleCloseCard(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    if (room.players[room.currentPlayerIndex].id === playerId) {
        sendGameState(room);
    }
}

function handleChat(playerId, message) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    addLog(room, `💬 ${player.name}: ${message.text}`, 'normal');
    sendGameState(room);
}

function checkBankruptcy(room, player) {
    if (player.money < 0) {
        let canRecover = false;
        
        player.properties.forEach(propId => {
            const data = room.propertyData[propId];
            if (data && !data.mortgaged) canRecover = true;
            if (data && data.houses > 0) canRecover = true;
        });
        
        if (!canRecover || player.money < -1000) {
            declareBankruptcy(room, player);
        }
    }
}

function declareBankruptcy(room, player) {
    // Use eliminatePlayer for consistent handling
    eliminatePlayer(room, player);
}

function handleDisconnect(playerId) {
    const room = findRoomByPlayer(playerId);
    if (!room) return;
    
    const player = room.players.find(p => p.id === playerId);
    if (!player) return;
    
    player.connected = false;
    
    // If game is in waiting state, just remove the player
    if (room.gameState === 'waiting') {
        room.players = room.players.filter(p => p.id !== playerId);
        addLog(room, `${player.name} left the room`, 'jail');
        
        // If host left, assign new host
        if (room.hostId === playerId && room.players.length > 0) {
            room.hostId = room.players[0].id;
            addLog(room, `${room.players[0].name} is now the host`, 'turn');
        }
        
        // If no players left, delete the room
        if (room.players.length === 0) {
            rooms.delete(room.code);
            return;
        }
        
        sendGameState(room);
        return;
    }
    
    // If game is playing, eliminate the disconnected player
    if (room.gameState === 'playing' && !player.bankrupt) {
        addLog(room, `🚪 ${player.name} disconnected - ELIMINATED!`, 'jail');
        
        // Return all their properties to the bank (fresh/unowned)
        player.properties.forEach(propId => {
            delete room.propertyData[propId];
            addLog(room, `📋 ${properties[propId].name} is now available`, 'property');
        });
        player.properties = [];
        player.money = 0;
        player.bankrupt = true;
        
        // If they were in an auction, remove them
        if (room.auctionState) {
            const auction = room.auctionState;
            const bidderIndex = auction.activeBidders.indexOf(playerId);
            if (bidderIndex !== -1) {
                auction.activeBidders.splice(bidderIndex, 1);
                if (auction.currentBidderIndex >= auction.activeBidders.length) {
                    auction.currentBidderIndex = 0;
                }
                // If they were the highest bidder, reset
                if (auction.currentBidder === playerId) {
                    auction.currentBidder = null;
                    auction.currentBid = 0;
                }
                checkAuctionEnd(room);
            }
        }
        
        // If there was a pending trade involving them, cancel it
        if (room.pendingTrade) {
            if (room.pendingTrade.from === playerId || room.pendingTrade.to === playerId) {
                addLog(room, `❌ Trade cancelled - player disconnected`, 'jail');
                room.pendingTrade = null;
            }
        }
        
        // Check for winner
        const activePlayers = room.players.filter(p => !p.bankrupt);
        if (activePlayers.length === 1) {
            room.gameState = 'ended';
            clearTurnTimer(room);
            addLog(room, `🏆 ${activePlayers[0].name} WINS THE GAME!`, 'turn');
            sendGameState(room);
            return;
        } else if (activePlayers.length === 0) {
            room.gameState = 'ended';
            clearTurnTimer(room);
            addLog(room, `🎮 Game Over - No players remaining`, 'turn');
            sendGameState(room);
            return;
        }
        
        // If it was their turn, move to next player
        if (room.players[room.currentPlayerIndex].id === playerId) {
            moveToNextPlayer(room);
        }
    }
    
    sendGameState(room);
}

function findRoomByPlayer(playerId) {
    for (const [code, room] of rooms) {
        if (room.players.find(p => p.id === playerId)) {
            return room;
        }
    }
    return null;
}

// Property data
const properties = [
    { id: 0, name: "GO", type: "corner" },
    { id: 1, name: "Mediterranean Ave", type: "property", color: "#8B4513", colorGroup: "brown", price: 60, rent: [2, 10, 30, 90, 160, 250], houseCost: 50 },
    { id: 2, name: "Community Chest", type: "chest" },
    { id: 3, name: "Baltic Ave", type: "property", color: "#8B4513", colorGroup: "brown", price: 60, rent: [4, 20, 60, 180, 320, 450], houseCost: 50 },
    { id: 4, name: "Income Tax", type: "tax", amount: 200 },
    { id: 5, name: "Reading Railroad", type: "railroad", price: 200, rent: [25, 50, 100, 200] },
    { id: 6, name: "Oriental Ave", type: "property", color: "#87CEEB", colorGroup: "lightblue", price: 100, rent: [6, 30, 90, 270, 400, 550], houseCost: 50 },
    { id: 7, name: "Chance", type: "chance" },
    { id: 8, name: "Vermont Ave", type: "property", color: "#87CEEB", colorGroup: "lightblue", price: 100, rent: [6, 30, 90, 270, 400, 550], houseCost: 50 },
    { id: 9, name: "Connecticut Ave", type: "property", color: "#87CEEB", colorGroup: "lightblue", price: 120, rent: [8, 40, 100, 300, 450, 600], houseCost: 50 },
    { id: 10, name: "Jail", type: "corner" },
    { id: 11, name: "St. Charles Place", type: "property", color: "#FF69B4", colorGroup: "pink", price: 140, rent: [10, 50, 150, 450, 625, 750], houseCost: 100 },
    { id: 12, name: "Electric Company", type: "utility", price: 150 },
    { id: 13, name: "States Ave", type: "property", color: "#FF69B4", colorGroup: "pink", price: 140, rent: [10, 50, 150, 450, 625, 750], houseCost: 100 },
    { id: 14, name: "Virginia Ave", type: "property", color: "#FF69B4", colorGroup: "pink", price: 160, rent: [12, 60, 180, 500, 700, 900], houseCost: 100 },
    { id: 15, name: "Pennsylvania RR", type: "railroad", price: 200, rent: [25, 50, 100, 200] },
    { id: 16, name: "St. James Place", type: "property", color: "#FFA500", colorGroup: "orange", price: 180, rent: [14, 70, 200, 550, 750, 950], houseCost: 100 },
    { id: 17, name: "Community Chest", type: "chest" },
    { id: 18, name: "Tennessee Ave", type: "property", color: "#FFA500", colorGroup: "orange", price: 180, rent: [14, 70, 200, 550, 750, 950], houseCost: 100 },
    { id: 19, name: "New York Ave", type: "property", color: "#FFA500", colorGroup: "orange", price: 200, rent: [16, 80, 220, 600, 800, 1000], houseCost: 100 },
    { id: 20, name: "Free Parking", type: "corner" },
    { id: 21, name: "Kentucky Ave", type: "property", color: "#FF0000", colorGroup: "red", price: 220, rent: [18, 90, 250, 700, 875, 1050], houseCost: 150 },
    { id: 22, name: "Chance", type: "chance" },
    { id: 23, name: "Indiana Ave", type: "property", color: "#FF0000", colorGroup: "red", price: 220, rent: [18, 90, 250, 700, 875, 1050], houseCost: 150 },
    { id: 24, name: "Illinois Ave", type: "property", color: "#FF0000", colorGroup: "red", price: 240, rent: [20, 100, 300, 750, 925, 1100], houseCost: 150 },
    { id: 25, name: "B&O Railroad", type: "railroad", price: 200, rent: [25, 50, 100, 200] },
    { id: 26, name: "Atlantic Ave", type: "property", color: "#FFFF00", colorGroup: "yellow", price: 260, rent: [22, 110, 330, 800, 975, 1150], houseCost: 150 },
    { id: 27, name: "Ventnor Ave", type: "property", color: "#FFFF00", colorGroup: "yellow", price: 260, rent: [22, 110, 330, 800, 975, 1150], houseCost: 150 },
    { id: 28, name: "Water Works", type: "utility", price: 150 },
    { id: 29, name: "Marvin Gardens", type: "property", color: "#FFFF00", colorGroup: "yellow", price: 280, rent: [24, 120, 360, 850, 1025, 1200], houseCost: 150 },
    { id: 30, name: "Go To Jail", type: "corner" },
    { id: 31, name: "Pacific Ave", type: "property", color: "#228B22", colorGroup: "green", price: 300, rent: [26, 130, 390, 900, 1100, 1275], houseCost: 200 },
    { id: 32, name: "North Carolina Ave", type: "property", color: "#228B22", colorGroup: "green", price: 300, rent: [26, 130, 390, 900, 1100, 1275], houseCost: 200 },
    { id: 33, name: "Community Chest", type: "chest" },
    { id: 34, name: "Pennsylvania Ave", type: "property", color: "#228B22", colorGroup: "green", price: 320, rent: [28, 150, 450, 1000, 1200, 1400], houseCost: 200 },
    { id: 35, name: "Short Line", type: "railroad", price: 200, rent: [25, 50, 100, 200] },
    { id: 36, name: "Chance", type: "chance" },
    { id: 37, name: "Park Place", type: "property", color: "#0000FF", colorGroup: "blue", price: 350, rent: [35, 175, 500, 1100, 1300, 1500], houseCost: 200 },
    { id: 38, name: "Luxury Tax", type: "tax", amount: 100 },
    { id: 39, name: "Boardwalk", type: "property", color: "#0000FF", colorGroup: "blue", price: 400, rent: [50, 200, 600, 1400, 1700, 2000], houseCost: 200 }
];

const colorGroups = {
    brown: [1, 3],
    lightblue: [6, 8, 9],
    pink: [11, 13, 14],
    orange: [16, 18, 19],
    red: [21, 23, 24],
    yellow: [26, 27, 29],
    green: [31, 32, 34],
    blue: [37, 39]
};

const chanceCards = [
    { text: "Advance to GO. Collect $200.", moveTo: 0 },
    { text: "Advance to Illinois Ave.", moveTo: 24 },
    { text: "Advance to St. Charles Place.", moveTo: 11 },
    { text: "Advance to nearest Utility.", nearestUtility: true },
    { text: "Advance to nearest Railroad.", nearestRailroad: true },
    { text: "Bank pays you dividend of $50.", money: 50 },
    { text: "Get Out of Jail Free.", jailCard: true },
    { text: "Go back 3 spaces.", moveBack: 3 },
    { text: "Go directly to Jail.", goToJail: true },
    { text: "Make general repairs: $25/house, $100/hotel.", repairs: { house: 25, hotel: 100 } },
    { text: "Pay poor tax of $15.", payMoney: 15 },
    { text: "Take a trip to Reading Railroad.", moveTo: 5 },
    { text: "Take a walk on the Boardwalk.", moveTo: 39, collectGo: false },
    { text: "Pay each player $50.", payEach: 50 },
    { text: "Your building loan matures. Collect $150.", money: 150 },
    { text: "You have won a crossword competition. Collect $100.", money: 100 }
];

const chestCards = [
    { text: "Advance to GO. Collect $200.", moveTo: 0 },
    { text: "Bank error in your favor. Collect $200.", money: 200 },
    { text: "Doctor's fees. Pay $50.", payMoney: 50 },
    { text: "From sale of stock you get $50.", money: 50 },
    { text: "Get Out of Jail Free.", jailCard: true },
    { text: "Go directly to Jail.", goToJail: true },
    { text: "Grand Opera Night. Collect $50 from every player.", collectEach: 50 },
    { text: "Holiday fund matures. Collect $100.", money: 100 },
    { text: "Income tax refund. Collect $20.", money: 20 },
    { text: "It's your birthday. Collect $10 from every player.", collectEach: 10 },
    { text: "Life insurance matures. Collect $100.", money: 100 },
    { text: "Hospital fees. Pay $100.", payMoney: 100 },
    { text: "School fees. Pay $50.", payMoney: 50 },
    { text: "Receive $25 consultancy fee.", money: 25 },
    { text: "Street repairs: $40/house, $115/hotel.", repairs: { house: 40, hotel: 115 } },
    { text: "You have won second prize in a beauty contest. Collect $10.", money: 10 },
    { text: "You inherit $100.", money: 100 }
];

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Monopoly server running on port ${PORT}`);
    console.log(`Open http://localhost:${PORT} in your browser`);
});