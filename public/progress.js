/** What a card shows while its video waits or is being made. */

const TICK_MS = 200;
const FADE_MS = 800;
/** Checking and storing the video comes after the last frame. */
const MOST = 0.99;

/** Times are guesses, so they are rounded more the longer they are. */
export function about(seconds) {
  if (seconds < 20) return 'a few seconds';
  if (seconds < 55) return `about ${Math.round(seconds / 10) * 10} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 6) / 10;
  return `about ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

function describe({ status, queuePosition }, left) {
  if (status === 'queued') {
    const line = queuePosition ? `${queuePosition} ahead in line` : 'Up next';
    if (left === null) return `${line}. We're taking a break, and go on by ourselves later`;
    return `${line}. Done in ${about(left)}`;
  }
  if (left === null) return "We're taking a break, and go on by ourselves later";
  const time = about(left);
  return `${time[0].toUpperCase()}${time.slice(1)} left`;
}

/**
 * Returns the elements and what updates them. Between two answers of the server the bar goes on at the
 * same speed. It never goes back, unless the video is started over.
 */
export function showProgress(first) {
  const picture = document.createElement('div');
  picture.className = 'frame';
  picture.hidden = true;
  const bar = document.createElement('progress');
  bar.setAttribute('aria-label', 'How much of the video is made');
  const text = document.createElement('p');
  text.className = 'hint';

  let render = first;
  let answeredAt = performance.now();
  let shown = 0;
  let frameUrl = null;

  function draw() {
    const since = (performance.now() - answeredAt) / 1000;
    const { status, progress, secondsLeft } = render;
    text.textContent = describe(render, secondsLeft && Math.max(0, secondsLeft - since));
    if (status === 'queued' || !progress) {
      // Without a value it only shows that something happens.
      bar.removeAttribute('value');
      shown = 0;
      return;
    }
    const expected = secondsLeft ? progress + ((1 - progress) * since) / secondsLeft : progress;
    shown = Math.max(shown, Math.min(expected, MOST));
    bar.value = shown;
    if (progress >= MOST) text.textContent = 'Checking the video';
    // It takes longer than we thought.
    else if (shown === MOST) text.textContent = 'Almost done';
    else text.textContent = `${Math.floor(shown * 100)}%. ${text.textContent}`;
  }

  /** Puts the new picture over the old one once it is there, so that nothing flickers. */
  async function showFrame(url) {
    if (!url || url === frameUrl) return;
    frameUrl = url;
    const image = new Image();
    image.alt = '';
    image.src = url;
    try {
      await image.decode();
    } catch {
      return;
    }
    // A later one may have been faster.
    if (url !== frameUrl) return;
    const before = [...picture.children];
    picture.hidden = false;
    picture.append(image);
    setTimeout(() => {
      for (const old of before) old.remove();
    }, FADE_MS);
  }

  function update(next) {
    if (next.progress < render.progress) shown = 0;
    render = next;
    answeredAt = performance.now();
    draw();
    showFrame(next.frameUrl);
  }

  const timer = setInterval(() => {
    // The card shows something else by now.
    if (bar.isConnected) draw();
    else clearInterval(timer);
  }, TICK_MS);
  update(first);
  return { elements: [picture, bar, text], update, percent: () => Math.floor(shown * 100) };
}

/** A button that asks the browser for notifications, or nothing if there is no point in asking. */
export function notifyButton() {
  if (!('Notification' in window) || Notification.permission !== 'default') return [];
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quiet';
  button.textContent = "Tell me when it's done";
  button.onclick = async () => {
    const answer = await Notification.requestPermission();
    if (answer === 'default') return;
    const said = document.createElement('p');
    said.className = 'hint';
    said.textContent =
      answer === 'granted'
        ? "We'll tell you, as long as this page is open in some tab"
        : 'Your browser blocks notifications from this site';
    button.replaceWith(said);
  };
  return [button];
}

/** Only for someone who is looking at something else. */
export function notify(title, body) {
  if (!document.hidden || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  try {
    const notification = new Notification(title, { body });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // Chrome on Android only lets service workers do this.
  }
}
