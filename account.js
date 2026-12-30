(() => {
  const dialog = $('#account-dialog');
  const message = $('#account-message');
  const views = [...dialog.querySelectorAll('[data-view]')];
  const accountButton = $('#account-open');
  const memoryForm = $('#note-form');
  let user = null;
  let available = false;
  let currentNotes = [];
  let resetToken = '';
  let verificationToken = '';
  let legalReturn = 'login';

  async function request(path, method = 'GET', data) {
    const response = await fetch(path, {
      method, credentials: 'same-origin',
      headers: data === undefined ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data)
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'The request could not be completed.'), { code: result.code });
    return result;
  }
  function notify(text, error = false) {
    message.textContent = text;
    message.classList.toggle('error', error);
    message.hidden = !text;
  }
  function view(name, keepMessage = false) {
    for (const section of views) section.hidden = section.dataset.view !== name;
    if (!keepMessage) notify('');
    if (!dialog.open) dialog.showModal();
    if (name === 'account') {
      $('#account-email').textContent = user?.email || '';
      $('#import-saved').hidden = !readSaved().length;
      $('#admin-open').hidden = !user?.isAdmin;
    }
    if (name === 'memory') loadMemory().catch(error => notify(error.message, true));
    if (name === 'admin') loadAdmin('0').catch(error => notify(error.message, true));
  }
  function updateIdentity() {
    accountButton.textContent = user ? 'Account settings' : 'Account';
    const profile = document.querySelector('.profile-row');
    profile.querySelector('strong').textContent = user ? 'Researcher' : 'Guest researcher';
    profile.querySelector('small').textContent = user ? user.email : 'Local preview';
  }
  async function setUser(nextUser) {
    user = nextUser;
    updateIdentity();
    saved = [];
    refreshSavedUi();
    if (user) {
      try { saved = (await request('/api/saved')).entries; }
      catch { showToast('Could not load your saved papers. Refresh to try again.'); }
    } else saved = readSaved();
    refreshSavedUi();
  }
  window.researchAccount = {
    get user() { return user; },
    updateSaved(method, entry) { return request('/api/saved', method, entry); }
  };
  const ready = (async () => {
    if (!['http:', 'https:'].includes(location.protocol)) return;
    try {
      const result = await request('/api/auth/me');
      available = true;
      if (result.user) await setUser(result.user);
      else updateIdentity();
    } catch { available = false; }
  })();
  accountButton.addEventListener('click', async () => {
    await ready;
    view(!available ? 'unavailable' : user ? 'account' : 'login');
  });
  $('#account-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => {
    dialog.querySelectorAll('input[type=password]').forEach(input => { input.value = ''; });
    $('#mfa-label').hidden = true;
    $('#login-form').elements.code.value = '';
    resetNoteForm();
  });
  dialog.addEventListener('click', event => {
    const link = event.target.closest('[data-view-link]');
    if (link) view(link.dataset.viewLink);
  });
  function onForm(selector, handler) {
    $(selector).addEventListener('submit', async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      notify('');
      try { await handler(Object.fromEntries(new FormData(form)), form); }
      catch (error) { notify(error.message || 'Something went wrong.', true); }
      finally { submit.disabled = false; }
    });
  }
  for (const action of ['login', 'register']) {
    onForm(`#${action}-form`, async (data, form) => {
      let result;
      try { result = await request(`/api/auth/${action}`, 'POST', data); }
      catch (error) {
        if (action === 'login' && error.code === 'mfa_required') {
          $('#mfa-label').hidden = false;
          form.elements.code.focus();
          notify('Enter the six digit code from your authenticator.');
          return;
        }
        if (action === 'login' && error.code === 'email_unverified') {
          notify('Verify your email before signing in. Use Resend verification to request a link.', true);
          return;
        }
        throw error;
      }
      if (action === 'register') {
        form.reset();
        view('login');
        notify('Check your email for a link to verify your account and set your password.');
        return;
      }
      await setUser(result.user);
      form.reset();
      $('#mfa-label').hidden = true;
      view('account');
      notify(action === 'register' ? 'Your account is ready.' : 'Signed in.');
    });
  }
  onForm('#resend-form', async (data, form) => {
    await request('/api/auth/resend-verification', 'POST', data);
    form.reset();
    notify('If verification is needed, a link has been requested.');
  });
  onForm('#verify-form', async (data, form) => {
    await request('/api/auth/verify', 'POST', { ...data, token: verificationToken });
    verificationToken = '';
    form.reset();
    view('login');
    notify('Email verified. You can sign in now.');
  });
  onForm('#forgot-form', async (data, form) => {
    await request('/api/auth/forgot', 'POST', data);
    form.reset();
    notify('If an account exists for that email, a reset link has been requested.');
  });
  let adminCursor = null;
  async function loadAdmin(after) {
    const result = await request('/api/admin/users?after=' + encodeURIComponent(after));
    const list = $('#admin-users');
    list.replaceChildren();
    for (const account of result.users) {
      const row = document.createElement('div');
      row.className = 'memory-note';
      const label = document.createElement('strong');
      label.textContent = account.email;
      const role = document.createElement('span');
      role.textContent = account.role + ' · Memory ' + (account.memoryEnabled ? 'on' : 'off');
      row.append(label, role);
      list.append(row);
    }
    adminCursor = result.next;
    $('#admin-more').hidden = !adminCursor;
  }
  $('#admin-more').addEventListener('click', () => {
    if (adminCursor) loadAdmin(adminCursor).catch(error => notify(error.message, true));
  });
  onForm('#reset-form', async (data, form) => {
    await request('/api/auth/reset', 'POST', { ...data, token: resetToken });
    resetToken = '';
    await setUser(null);
    form.reset();
    view('login');
    notify('Password updated. You can sign in now.');
  });
  onForm('#password-form', async (data, form) => {
    await request('/api/auth/change-password', 'POST', data);
    form.reset();
    view('account');
    notify('Password updated. Other sessions were signed out.');
  });
  $('#sign-out').addEventListener('click', async () => {
    try {
      await request('/api/auth/logout', 'POST', {});
      await setUser(null);
      dialog.close();
      showToast('Signed out');
    } catch (error) { notify(error.message, true); }
  });
  $('#import-saved').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const entries = readSaved();
      for (const entry of entries) await request('/api/saved', 'PUT', paperEntry(entry.work));
      saved = (await request('/api/saved')).entries;
      refreshSavedUi();
      button.hidden = true;
      notify('Papers imported into your account.');
    } catch (error) { notify(error.message, true); }
    finally { button.disabled = false; }
  });
  function resetNoteForm() {
    memoryForm.reset();
    $('#cancel-note').hidden = true;
  }
  async function loadMemory() {
    const result = await request('/api/memory');
    currentNotes = result.notes;
    $('#memory-enabled').checked = result.enabled;
    for (const control of memoryForm.querySelectorAll('input, textarea, button')) control.disabled = !result.enabled;
    const list = $('#memory-notes');
    list.replaceChildren();
    if (!currentNotes.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No saved notes yet.';
      list.append(empty);
    }
    for (const note of currentNotes) {
      const row = document.createElement('div');
      row.className = 'memory-note';
      const title = document.createElement('strong');
      title.textContent = note.title;
      const edit = document.createElement('button');
      edit.type = 'button'; edit.textContent = 'Edit'; edit.disabled = !result.enabled;
      edit.addEventListener('click', () => {
        memoryForm.elements.id.value = note.id;
        memoryForm.elements.title.value = note.title;
        memoryForm.elements.content.value = note.content;
        $('#cancel-note').hidden = false;
        memoryForm.elements.title.focus();
      });
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        if (!confirm('Delete this research note?')) return;
        try {
          await request('/api/memory', 'DELETE', { id: note.id });
          resetNoteForm(); await loadMemory(); notify('Note deleted.');
        } catch (error) { notify(error.message, true); }
      });
      row.append(title, edit, remove); list.append(row);
    }
  }
  $('#memory-enabled').addEventListener('change', async event => {
    try {
      await request('/api/memory', 'PUT', { enabled: event.target.checked });
      await loadMemory();
      notify('Memory preference saved.');
    } catch (error) {
      event.target.checked = !event.target.checked;
      notify(error.message, true);
    }
  });
  onForm('#note-form', async data => {
    await request('/api/memory', 'PUT', data);
    resetNoteForm(); await loadMemory(); notify('Note saved.');
  });
  $('#cancel-note').addEventListener('click', resetNoteForm);
  $('#delete-notes').addEventListener('click', async () => {
    if (!confirm('Delete all research notes? This cannot be undone.')) return;
    try {
      await request('/api/memory', 'DELETE', { all: true });
      resetNoteForm(); await loadMemory(); notify('All notes deleted.');
    } catch (error) { notify(error.message, true); }
  });
  $('#export-notes').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(currentNotes, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = 'researchpilot-notes.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const policies = {
    terms: ['Terms and Conditions', [
      'ResearchPilot helps you discover and organize academic research. You are responsible for how you use the service and for respecting the rights of publishers and authors.',
      'Paper records are provided by OpenAlex. Access to full text depends on the publisher or repository.',
      'This is a starter policy for review before a public launch.'
    ]],
    privacy: ['Privacy and security', [
      'Your account stores your email, a protected password hash, saved papers, and research notes. Account data is used to provide your workspace.',
      'Paper searches are sent through the ResearchPilot server to OpenAlex. If password recovery email is configured, your email address is shared with the delivery provider for that request.',
      'Administrators can view account email addresses, roles, and memory settings in the user directory. The directory does not include passwords, saved papers, or research notes.',
      'You can manage and export research notes in Account settings. Turning memory off prevents new notes from being saved. Existing notes remain available for export or deletion.',
      'This is a starter policy for review before a public launch.'
    ]],
    cookies: ['Cookie preferences', [
      'An essential session cookie keeps you signed in. Appearance preferences and guest reading lists use browser storage on this device.'
    ]]
  };
  function legal(name) {
    if (!policies[name]) return;
    const active = views.find(section => !section.hidden)?.dataset.view;
    legalReturn = active && active !== 'legal' ? active : user ? 'account' : 'login';
    const [title, paragraphs] = policies[name];
    $('#legal-title').textContent = title;
    const content = $('#legal-content');
    content.replaceChildren();
    for (const paragraph of paragraphs) {
      const p = document.createElement('p'); p.textContent = paragraph; content.append(p);
    }
    if (name === 'cookies') {
      const label = document.createElement('label');
      label.className = 'memory-switch';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = localStorage.getItem('researchpilot-remember-theme') !== 'no';
      checkbox.addEventListener('change', () => {
        localStorage.setItem('researchpilot-remember-theme', checkbox.checked ? 'yes' : 'no');
        if (checkbox.checked) localStorage.setItem('researchpilot-theme', document.documentElement.dataset.theme);
        else localStorage.removeItem('researchpilot-theme');
      });
      label.append(checkbox, document.createTextNode(' Remember appearance on this device'));
      content.append(label);
    }
    view('legal');
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-legal]');
    if (button) legal(button.dataset.legal);
  });
  $('#legal-back').addEventListener('click', () => {
    if (['account', 'password', 'memory'].includes(legalReturn) && !user) view('login');
    else view(legalReturn);
  });
  const fragment = new URLSearchParams(location.hash.slice(1));
  const verify = fragment.get('verify');
  if (verify && /^[a-f0-9]{64}$/.test(verify)) {
    verificationToken = verify;
    history.replaceState(null, '', location.pathname);
    ready.then(() => view(available ? 'verify' : 'unavailable'));
  }
  const reset = fragment.get('reset') || new URL(location.href).searchParams.get('reset');
  if (reset && /^[a-f0-9]{64}$/.test(reset)) {
    resetToken = reset;
    const clean = new URL(location.href);
    clean.searchParams.delete('reset');
    if (clean.hash.startsWith('#reset=')) clean.hash = '';
    history.replaceState(null, '', clean);
    ready.then(() => view(available ? 'reset' : 'unavailable'));
  }
})();
