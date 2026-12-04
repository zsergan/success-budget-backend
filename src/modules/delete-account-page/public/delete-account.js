// Runs on /delete-account. Talks to the same origin's /api/v1 only. The
// deletion token and the reset token live in this closure: never in the URL,
// storage, cookies or logs. Server text is set with textContent only.
(function () {
  'use strict';

  var API = '/api/v1/users';
  var SECTIONS = ['sign-in', 'reset', 'active', 'pending', 'finalizing', 'deleted', 'cancelled'];
  var MESSAGES = {
    INVALID_CREDENTIALS: 'The email or password is wrong.',
    EMAIL_NOT_VERIFIED: 'This account has not confirmed its email yet. Confirm it in the app first.',
    ACCOUNT_DELETION_SESSION_INVALID: 'Your sign-in on this page ended. Sign in again.',
    ACCOUNT_DELETION_CANCEL_CLOSED: 'It is too late to cancel: the deletion has started.',
    ACCOUNT_DELETION_NOT_PENDING: 'There is no scheduled deletion to cancel.',
    PASSWORD_RESET_CODE_INVALID: 'The code is wrong. Check it and try again.',
    PASSWORD_RESET_CODE_UNUSABLE: 'The code expired or was used up. Request a new one.',
    PASSWORD_RESET_AUTHORIZATION_INVALID: 'The reset took too long. Start again.',
  };

  var deletionToken = null;
  var resetEmail = null;
  var resetToken = null;
  var expiryTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function show(name) {
    SECTIONS.forEach(function (section) {
      $(section).hidden = section !== name;
    });
    $('session-note').hidden = !deletionToken || name === 'deleted' || name === 'cancelled';
  }

  function showError(text) {
    $('info').hidden = true;
    $('error').textContent = text;
    $('error').hidden = !text;
  }

  function minutes(seconds) {
    var value = Math.max(1, Math.ceil(seconds / 60));

    return value + ' minute' + (value === 1 ? '' : 's');
  }

  function errorText(response, body) {
    if (response.status === 429) {
      var wait = Number(response.headers.get('Retry-After'));

      return 'Too many attempts. Try again' + (wait > 0 ? ' in ' + minutes(wait) : ' later') + '.';
    }

    if (body && MESSAGES[body.code]) {
      return MESSAGES[body.code];
    }

    if (body && typeof body.message === 'string') {
      return body.message;
    }

    if (body && Array.isArray(body.message)) {
      return body.message.join(' ');
    }

    return 'Something went wrong. Try again.';
  }

  function call(method, path, body) {
    var headers = { Accept: 'application/json' };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    if (deletionToken) {
      headers['X-Account-Deletion-Token'] = deletionToken;
    }

    return fetch(API + path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    }).then(function (response) {
      return response.text().then(function (text) {
        var parsed = null;

        try {
          parsed = text ? JSON.parse(text) : null;
        } catch (ignored) {
          parsed = null;
        }

        if (!response.ok) {
          var error = new Error(errorText(response, parsed));
          error.code = parsed && parsed.code;
          throw error;
        }

        return parsed;
      });
    });
  }

  function busy(form, value) {
    var buttons = form.querySelectorAll('button');

    for (var i = 0; i < buttons.length; i++) {
      buttons[i].disabled = value;
    }
  }

  function submit(form, work) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      showError('');
      busy(form, true);
      Promise.resolve()
        .then(work)
        .catch(function (error) {
          if (error.code === 'ACCOUNT_DELETION_SESSION_INVALID') {
            forget();
          }

          showError(error.message);
        })
        .then(function () {
          busy(form, false);
        });
    });
  }

  function forget() {
    deletionToken = null;
    clearTimeout(expiryTimer);
    show('sign-in');
  }

  function fill(list, items, describe) {
    list.textContent = '';
    items.forEach(function (item) {
      var entry = document.createElement('li');
      entry.textContent = describe(item);
      list.appendChild(entry);
    });
  }

  function render(status) {
    clearTimeout(expiryTimer);

    if (status.state !== 'deleted') {
      var left = Date.parse(status.session_expires_at) - Date.parse(status.server_time);
      expiryTimer = setTimeout(
        function () {
          forget();
          showError(MESSAGES.ACCOUNT_DELETION_SESSION_INVALID);
        },
        Math.max(0, left),
      );
    }

    if (status.state === 'active') {
      var impact = status.impact;
      fill($('deleted-spaces'), impact.deleted_spaces, function (space) {
        return space.name;
      });
      fill($('kept-spaces'), impact.kept_spaces, function (space) {
        var others = space.member_count - 1;
        var text = space.name + ' (' + others + ' other member' + (others === 1 ? '' : 's') + ')';

        return space.new_owner ? text + ', owned next by ' + space.new_owner.name : text;
      });
      $('deleted-spaces-block').hidden = impact.deleted_spaces.length === 0;
      $('kept-spaces-block').hidden = impact.kept_spaces.length === 0;
      $('request-confirm').checked = false;
    }

    if (status.state === 'pending') {
      var deadline = new Date(status.scheduled_for);
      $('pending-deadline').textContent = deadline.toLocaleString(undefined, {
        dateStyle: 'long',
        timeStyle: 'short',
      });
      $('pending-deadline-utc').textContent = deadline.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    }

    if (status.state === 'deleted') {
      deletionToken = null;
    }

    show(status.state);
  }

  submit($('sign-in-form'), function () {
    var password = $('sign-in-password');

    return call('POST', '/account-deletion/session', {
      email: $('sign-in-email').value.trim(),
      password: password.value,
    }).then(function (created) {
      password.value = '';
      deletionToken = created.deletion_token;
      render(created.status);
    });
  });

  submit($('request-form'), function () {
    var mode = $('request-form').querySelector('input[name="mode"]:checked').value;

    return call('POST', '/account-deletion/request', { mode: mode }).then(render);
  });

  $('cancel').addEventListener('click', function () {
    showError('');
    $('cancel').disabled = true;
    call('POST', '/account-deletion/cancel')
      .then(function () {
        deletionToken = null;
        clearTimeout(expiryTimer);
        show('cancelled');
      })
      .catch(function (error) {
        if (error.code === 'ACCOUNT_DELETION_SESSION_INVALID') {
          forget();
        }

        showError(error.message);
      })
      .then(function () {
        $('cancel').disabled = false;
      });
  });

  $('forgot').addEventListener('click', function () {
    showError('');
    $('reset-email').value = $('sign-in-email').value.trim();
    $('reset-request-form').hidden = false;
    $('reset-verify-form').hidden = true;
    $('reset-complete-form').hidden = true;
    show('reset');
  });

  $('reset-back').addEventListener('click', function () {
    showError('');
    resetToken = null;
    show('sign-in');
  });

  submit($('reset-request-form'), function () {
    resetEmail = $('reset-email').value.trim();

    return call('POST', '/password-reset/request', { email: resetEmail }).then(function () {
      $('reset-request-form').hidden = true;
      $('reset-verify-form').hidden = false;
    });
  });

  submit($('reset-verify-form'), function () {
    return call('POST', '/password-reset/verify', { email: resetEmail, code: $('reset-code').value.trim() }).then(
      function (verified) {
        resetToken = verified.reset_token;
        $('reset-code').value = '';
        $('reset-verify-form').hidden = true;
        $('reset-complete-form').hidden = false;
      },
    );
  });

  submit($('reset-complete-form'), function () {
    var password = $('reset-password');

    return call('POST', '/password-reset/complete', { reset_token: resetToken, password: password.value }).then(
      function () {
        password.value = '';
        resetToken = null;
        $('sign-in-email').value = resetEmail;
        show('sign-in');
        $('info').textContent = 'Your password was changed. Sign in with the new one.';
        $('info').hidden = false;
      },
    );
  });

  show('sign-in');
})();
