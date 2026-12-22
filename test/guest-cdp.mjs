// SPDX-License-Identifier: GPL-2.0-or-later
// A detached worker or lost tracingComplete event must not strand a run.
export async function cdpDeadline(reply,ms = 30_000) {
  let timer;
  try {
    const timeout = new Promise((_,reject) => {
      timer = setTimeout(() => reject(Error('Chromium diagnostic timeout')),ms);
    });
    return await Promise.race([reply,timeout]);
  } finally {
    clearTimeout(timer);
  }
}
