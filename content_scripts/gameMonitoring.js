import { incrementHue } from "./rewardCalculation.js";
import { applyGladiatorPenalty } from "./rewardCalculation.js";
import {
  getActivePerks,
  setWinningStreak,
  getWinningStreak,
  setGladiatorLossBuffer,
  getGladiatorLossBuffer,
  resetGladiatorLossBuffer,
  setAllowGladiatorPerkRemoval,
  setPlayingId,
  getPlayingId,
  setHasPlayedBefore,
  setPreparationStatus,
  getPreparationStatus,
  updateActivePerks,
} from "./storageManagement.js";
import { PREPARATION_TIME } from "./constants.js";
import {
  startAnalysisTimer,
  updateProgressBar
} from "./uiUpdates.js";
import * as pgnParser from '@mliebelt/pgn-parser';
import {
  getUsername,
  getPlayerColor,
  getGameIdFromPath,
  getAnalysisBoard
} from "./lichessPage.js";

export const getUserColor = () => {
  console.log("Attempting to get user color...");
  const userName = getUsername();
  if (!userName) {
    console.log("User tag not found");
    return null;
  }
  console.log(`Username found: ${userName}`);

  const color = getPlayerColor(userName);
  console.log(color ? `User is playing as: ${color}` : "User color not determined");
  return color;
};

export const checkForWinOrLoss = (userColor, game) => {
  console.log("Checking for win or loss using PGN data...");
  const result = { win: false, loss: false };

  if ((userColor === 'white' && game.tags.Result === '1-0') ||
    (userColor === 'black' && game.tags.Result === '0-1')) {
    result.win = true;
  } else if ((userColor === 'white' && game.tags.Result === '0-1') ||
    (userColor === 'black' && game.tags.Result === '1-0')) {
    result.loss = true;
  }

  console.log("Returning result:", result);
  return result;
};

export const fetchParsedGame = async () => {
  const playingId = await getPlayingId();
  if (!playingId) {
    console.log("No playing ID found");
    return null;
  }
  console.log(`Playing ID found: ${playingId}`);

  const apiUrl = `https://lichess.org/game/export/${playingId}?pgnInJson=true`;
  try {
    const response = await fetch(apiUrl);
    if (!response.ok) {
      throw new Error(`API request failed with status ${response.status}`);
    }

    const data = await response.text();
    const parsedGames = pgnParser.parse(data);
    const game = parsedGames[0];

    return game;

  } catch (error) {
    console.error("Error fetching game data from Lichess API:", error);
    return null;
  }
};

const STREAM_RETRY_DELAY_MS = 3000;
const STREAM_MAX_RETRY_DELAY_MS = 60000;
// lichess asks API clients to wait a full minute after a 429.
const STREAM_RATE_LIMIT_DELAY_MS = 60000;

let activeStream = null;

export const stopGameStream = () => {
  activeStream?.controller.abort();
  activeStream = null;
};

const waitUnlessAborted = (ms, signal) => new Promise((resolve) => {
  const onAbort = () => {
    clearTimeout(timer);
    resolve();
  };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve();
  }, ms);
  signal.addEventListener('abort', onAbort, { once: true });
});

const isGameFinishedEvent = (data) => Boolean(data?.statusName) && data.statusName !== 'started';

const handleStreamEvent = async (data, userColor) => {
  if (data.statusName === 'started') {
    const user1 = data.players.white.userId;
    const user2 = data.players.black.userId;

    await setHasPlayedBefore(false);

    const crosstableResponse = await fetch(`https://lichess.org/api/crosstable/${user1}/${user2}`);
    const crosstableData = await crosstableResponse.json();
    if (crosstableData.nbGames > 0) {
      await setHasPlayedBefore(true);
    }
  }

  if (isGameFinishedEvent(data)) {
    console.log('The game has finished.', data);
    const game = await fetchParsedGame();
    if (game) {
      const result = checkForWinOrLoss(userColor, game);
      const activePerks = await getActivePerks();
      if (result.win) {
        const winningStreak = await getWinningStreak();
        await setWinningStreak(winningStreak + 1);

        if (activePerks.includes('gladiator')) {
          const gladiatorLossBuffer = await getGladiatorLossBuffer();
          await setGladiatorLossBuffer(gladiatorLossBuffer + 1);
        }
        await incrementHue(game);
      } else if (result.loss) {
        setWinningStreak(0);
        if (activePerks.includes('gladiator')) {
          const gladiatorLossBuffer = await getGladiatorLossBuffer();
          if (gladiatorLossBuffer > 0) {
            await setGladiatorLossBuffer(gladiatorLossBuffer - 1);
            await updateProgressBar();
          } else {
            await resetGladiatorLossBuffer();
            await applyGladiatorPenalty();
            await setAllowGladiatorPerkRemoval(true);
            await updateActivePerks('gladiator', false);
          }
        }
        if (activePerks.includes('preparation')) {
          await setPreparationStatus(false);
        }
      }
      await setPlayingId(null);
      updateProgressBar();
    }
  }
};

const readUntilGameFinished = async (response, userColor) => {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let ndjsonBuffer = '';

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return false;
    }

    ndjsonBuffer += decoder.decode(value, { stream: true });
    const lines = ndjsonBuffer.split('\n');
    ndjsonBuffer = lines.pop();

    for (const line of lines) {
      if (!line.trim()) continue;

      let data = null;
      try {
        data = JSON.parse(line);
        console.log(`[${new Date().toISOString()}] Received data:`, data);
        await handleStreamEvent(data, userColor);
      } catch (error) {
        console.error('Error parsing NDJSON line:', error);
      }

      if (isGameFinishedEvent(data)) {
        return true;
      }
    }
  }
};

export const fetchGameStream = async (playingId, userColor) => {
  if (activeStream?.playingId === playingId) {
    console.log('FetchGameStream: already watching this game');
    return;
  }
  stopGameStream();

  const controller = new AbortController();
  const { signal } = controller;
  activeStream = { playingId, controller };

  let retryDelay = STREAM_RETRY_DELAY_MS;
  while (!signal.aborted) {
    let delay = retryDelay;
    try {
      const streamId = Math.random().toString(36).substring(2, 12);
      const response = await fetch(`https://lichess.org/api/stream/games/${streamId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain'
        },
        body: playingId,
        signal
      });

      if (response.status === 429) {
        console.log('FetchGameStream: rate limited by lichess');
        delay = STREAM_RATE_LIMIT_DELAY_MS;
      } else if (!response.ok) {
        throw new Error(`API request failed with status ${response.status}`);
      } else {
        retryDelay = STREAM_RETRY_DELAY_MS;
        delay = retryDelay;
        if (await readUntilGameFinished(response, userColor)) break;
        console.log('FetchGameStream: stream ended before the game finished');
      }
    } catch (error) {
      if (signal.aborted) break;
      console.error("Error with game stream from Lichess API:", error);
    }

    console.log(`FetchGameStream: reconnecting in ${delay / 1000}s...`);
    await waitUnlessAborted(delay, signal);
    retryDelay = Math.min(retryDelay * 2, STREAM_MAX_RETRY_DELAY_MS);
  }

  // reader.cancel() alone can leave the connection open in Firefox, still holding one of lichess's per-IP stream slots.
  controller.abort();
  if (activeStream?.controller === controller) {
    activeStream = null;
  }
};

export const isPlayingGame = () => {
  return new Promise((resolve, reject) => {
    const userName = getUsername();
    if (!userName) {
      console.log("User tag not found");
      resolve(false);
      return;
    }

    const apiUrl = `https://lichess.org/api/users/status?ids=${userName}&withGameIds=true`;

    fetch(apiUrl)
      .then(response => {
        if (!response.ok) {
          throw new Error(`API request failed with status ${response.status}`);
        }
        return response.json();
      })
      .then(data => {
        if (data && data.length > 0) {
          const userStatus = data[0];
          const isPlaying = userStatus.playing && getGameIdFromPath() === userStatus.playingId;

          if (isPlaying) {
            setPlayingId(userStatus.playingId).then(() => {
              console.log("Playing ID stored:", userStatus.playingId);
            });
          }

          console.log(isPlaying ? "User is playing a game" : "User is not playing a game");
          resolve(isPlaying);
        } else {
          console.log("No data received from API or user not found");
          resolve(false);
        }
      })
      .catch(error => {
        console.error("Error fetching user status from Lichess API:", error);
        resolve(false);
      });
  });
};

export const monitorGame = async () => {
  console.log("Monitoring game...");
  const userColor = getUserColor();
  if (!userColor) return;

  const playingId = await getPlayingId();
  if (!playingId) return;

  fetchGameStream(playingId, userColor);
};

export const checkUrlAndStartMonitoring = async () => {
  const activePerks = await getActivePerks();
  if (getGameIdFromPath()) {
    isPlayingGame().then((isPlaying) => {
      if (isPlaying) {
        monitorGame();
      } else {
        console.log("User is not playing in this game, no monitoring needed");
      }
    });
  }
  if (activePerks.includes('preparation')) {
    const isPreparationMet = await getPreparationStatus();
    if (getAnalysisBoard() && !isPreparationMet) {
      console.log('Preparation perk selected and analysis board detected, starting timer');
      startAnalysisTimer(PREPARATION_TIME);
    }
  } else {
    console.log('No monitoring needed');
  }
};
