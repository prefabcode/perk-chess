export const BOARD_SELECTOR = 'cg-board';
export const BOARD_2D_SELECTOR = 'body .is2d.is2d cg-board';
export const ANALYSIS_CLOCK_CLASS = 'analyse__clock';

export const getUsername = () => {
  const userTag = document.getElementById('user_tag');
  return userTag ? userTag.innerText.trim() : null;
};

export const getPlayerColor = (userName) => {
  const playerContainers = document.querySelectorAll('.game__meta__players .player');
  for (const player of playerContainers) {
    const anchor = player.querySelector('a');
    if (anchor && anchor.href.includes(userName)) {
      return player.classList.contains('black') ? 'black' : 'white';
    }
  }
  return null;
};

export const getGameIdFromPath = () =>
  window.location.pathname.match(/^\/game\/([a-zA-Z0-9]{8})/)?.[1] ?? null;

export const getAnalysisBoard = () => document.querySelector('.analyse__board.main-board');

export const areRatingsHidden = () => document.body.classList.contains('no-rating');

export const mountInHeader = (element) => {
  const header = document.querySelector('header');
  if (!header) return false;
  header.insertBefore(element, header.querySelector('.site-buttons'));
  return true;
};
