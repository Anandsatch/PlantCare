// Signs a browser test in to the local preview. The context keeps the cookie.
exports.signIn = async (context, base, testId) => {
  const response = await context.request.post(base.origin + '/signin', {
    form: { password: 'local-only-' + testId },
    maxRedirects: 0,
  });
  if (response.status() !== 303) throw new Error('Sign-in failed with status ' + response.status());
};
