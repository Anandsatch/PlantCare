// Signs a browser test in to the local preview. The context keeps the cookie.
// The tests share one server, so each keeps its plants to itself unless it asks for the shared garden.
exports.signIn = async (context, base, testId, { shareGarden = false } = {}) => {
  if (!shareGarden) await context.route('**/api/garden**', (route) => route.fulfill({ status: 503, json: { ok: false } }));
  const response = await context.request.post(base.origin + '/signin', {
    form: { password: 'local-only-' + testId },
    maxRedirects: 0,
  });
  if (response.status() !== 303) throw new Error('Sign-in failed with status ' + response.status());
};
