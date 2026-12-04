export const THEME_KEY = 'pullo-theme';

/** Runs in <head> before first paint so the page never flashes the wrong theme. */
export const THEME_SCRIPT = `try{document.documentElement.dataset.theme=localStorage.getItem('${THEME_KEY}')==='dark'?'dark':'light'}catch(e){}`;
