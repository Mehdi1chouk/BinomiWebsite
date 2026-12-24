// Someone who can't use the site for now: banned, or suspended until a date.
// A suspension ends by itself: only the date is compared, nothing has to run.
const isSuspended = (user) => !!user?.suspendedUntil && new Date(user.suspendedUntil) > new Date();
const isBlocked = (user) => !!user && (!!user.isBanned || isSuspended(user));

// To put in a UserModel query, to leave them out.
const notBlocked = () => ({ isBanned: { $ne: true }, suspendedUntil: { $not: { $gt: new Date() } } });

const suspensionEnd = (date) => new Date(date).toLocaleString('fr-FR', {
    timeZone: 'Africa/Tunis', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

// The same answer at login and on any other request: the site then shows the
// "blocked" page with this message.
const suspendedAnswer = (user) => ({
    message: `Votre compte est suspendu jusqu'au ${suspensionEnd(user.suspendedUntil)}. Raison : ${user.suspendReason}`,
    banned: true,
    suspendedUntil: user.suspendedUntil,
});

module.exports = { isSuspended, isBlocked, notBlocked, suspensionEnd, suspendedAnswer };
