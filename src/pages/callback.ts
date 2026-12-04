import '../styles/base.css';
import { finishOAuth } from '../lib/oauth';
import { forgetLegacyKeys, profileKey, setSession } from '../lib/session';
import { connectAccount, currentUser, openProfile } from '../lib/store';
import { url } from '../lib/paths';

const status = document.getElementById('oauth-status')!;
const detail = document.getElementById('oauth-detail')!;
const back = document.getElementById('oauth-back') as HTMLAnchorElement;
back.href = url('dashboard/#/accounts');

finishOAuth()
  .then((r) => {
    if ('login' in r) {
      // Signed in to Crosspost. The profile this browser used before stays only if it was this person's.
      const before = currentUser()?.email;
      openProfile(profileKey(r.user), r.user.name, r.same ? before : null);
      setSession({ key: r.key, user: r.user });
      if (r.same) forgetLegacyKeys();
      sessionStorage.removeItem('crosspost:invite');
      // Back to where the person wanted to go (e.g. a video shared from the iPhone).
      const target = sessionStorage.getItem('crosspost:after-login');
      sessionStorage.removeItem('crosspost:after-login');
      status.textContent = 'Angemeldet!';
      detail.textContent = `Willkommen${r.user.name ? `, ${r.user.name}` : ''}. Du wirst weitergeleitet…`;
      setTimeout(() => location.replace(url(`dashboard/${target && /^#\/[\w/?=&%.-]*$/.test(target) ? target : '#/'}`)), 600);
      return;
    }
    connectAccount(r.platform, r.handle, r.auth);
    status.textContent = 'Verbunden!';
    detail.textContent = `${r.handle} ist jetzt verbunden. Du wirst weitergeleitet…`;
    setTimeout(() => location.replace(url('dashboard/#/accounts')), 900);
  })
  .catch((e: Error) => {
    status.textContent = 'Das hat nicht geklappt';
    detail.textContent = e.message;
    back.hidden = false;
  });
