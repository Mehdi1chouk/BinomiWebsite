const ChatModel = require('../models/Chat.model');

const NO_CONVERSATION_MESSAGE = "Vous pourrez écrire à cette personne quand votre demande de contact sera acceptée.";

// A conversation only starts when a contact request is accepted (see
// acceptNotification), so having one means both people agreed.
const haveConversation = async (userId, otherId) =>
    !!(await ChatModel.exists({
        $or: [
            { sender: userId, receiver: otherId },
            { sender: otherId, receiver: userId }
        ]
    }));

module.exports = { haveConversation, NO_CONVERSATION_MESSAGE };
