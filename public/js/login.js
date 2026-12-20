const form = document.querySelector('#loginForm');
const error = document.querySelector('#loginError');
const button = document.querySelector('#signIn');
const loader = button.querySelector('.loader');

document.querySelector('#togglePassword').addEventListener('click', (e) => {
  const password = document.querySelector('#password');
  password.type = password.type === 'password' ? 'text' : 'password';
  e.currentTarget.textContent = password.type === 'password' ? 'SHOW' : 'HIDE';
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  error.hidden = true;
  button.disabled = true;
  loader.hidden = false;
  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: document.querySelector('#username').value,
        password: document.querySelector('#password').value,
        remember: document.querySelector('#remember').checked,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Sign in failed');
    location.replace('/');
  } catch (e) {
    error.textContent = e.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
    loader.hidden = true;
  }
});
