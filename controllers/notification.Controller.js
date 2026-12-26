const mongoose = require('mongoose');
const NotificationModel = require('../models/Notification.model');
const UserModel = require("../models/User.model");
const { getIO } = require('../socketio'); // Import Socket.IO instance
const ChatModel = require('../models/Chat.model');
const RoomModel = require('../models/Room.model');
const { photoUrl, photoUrlFor, photoUrlForUser } = require('../utils/photoUrl');
const { sendPushToUser } = require('../utils/sendPushNotification');
const { convertInterests } = require('../utils/convertInterests');
const { haveConversation, NO_CONVERSATION_MESSAGE } = require('../utils/haveConversation');
const { notBlocked } = require('../utils/userAccess');
const { recordContact, recordColocation } = require('../utils/history');
const { STILL_BINOME_MESSAGE, binomeHousesOf, leaveHouse } = require('../utils/binomeHouses');

// const sendNotification = async(req, res) => {
//     try {
//         const { senderId, receiverId, message } = req.body; // Get request data


//         // Verify sender and receiver exist
//         const sender = await UserModel.findById(senderId);
//         const receiver = await UserModel.findById(receiverId);

//         if (!sender || !receiver) {
//             return res.status(404).json({ message: 'Sender or Receiver not found' });
//         }

//         // Save notification to the database
//         const notification = new NotificationModel({
//             sender: senderId,
//             receiver: receiverId,
//             message
//         });

//         await notification.save();
//         console.log('Notification saved in database:', notification);
//          const populatedNotification = await NotificationModel.findById(notification._id)
//             .populate('sender', 'firstname lastname photo');
        
//         // Emit notification to all connected clients
//         const io = getIO();
//         io.emit('receive_notification', {
//             _id: notification._id,
//             sender: populatedNotification.sender,
//             receiverId: receiverId,
//             message,
//             createdAt: notification.createdAt
//         });
        
//         res.status(200).json({ 
//             message: 'Notification sent successfully',
//             notification 
//         });
        
//     } catch (error) {
//         console.error('Error sending notification:', error);
//         res.status(500).json({
//             message: 'Error sending notification',
//             error: process.env.NODE_ENV === 'production' ? undefined : error.message
//         });
//     }
// };


// Add these new functions to your existing notification controller

const RECEIVER_NOT_VERIFIED = "Cette personne n'a pas encore vérifié son profil : elle ne peut pas recevoir de demandes.";

// Check relationship status between two users


const checkNotificationStatus = async (req, res) => {
  try {
    const { receiverId, senderId } = req.query;

    if (!receiverId || !senderId) {
      return res.status(400).json({ error: 'Both receiverId and senderId are required' });
    }

    // Unlike checkExistingConversation/getBinomeStatus (which always use
    // req.user._id as one side), this endpoint took both ids from the query
    // string — any logged-in user could ask about two OTHER arbitrary users'
    // contact-request status. The frontend only ever calls this with the
    // caller's own id as one of the two, so enforcing that here costs nothing.
    if (req.user._id !== senderId && req.user._id !== receiverId) {
      return res.status(403).json({ error: 'Vous ne pouvez consulter que vos propres relations.' });
    }

    // Check for pending notifications (both directions) — contact requests only,
    // so an in-progress binome proposal between existing friends doesn't get
    // mistaken for a fresh contact request.
    const pendingNotification = await NotificationModel.findOne({
      type: 'contact',
      $or: [
        { sender: senderId, receiver: receiverId, status: 'pending' },
        { sender: receiverId, receiver: senderId, status: 'pending' }
      ]
    });

    // Check for accepted notifications (both directions)
    const acceptedNotification = await NotificationModel.findOne({
      type: 'contact',
      $or: [
        { sender: senderId, receiver: receiverId, status: 'accepted' },
        { sender: receiverId, receiver: senderId, status: 'accepted' }
      ]
    });

    // Only ever answers "did I already send one": telling someone that a given
    // person is interested in them would give away the anonymous sender.
    const otherId = req.user._id === senderId ? receiverId : senderId;
    const interestSent = await NotificationModel.exists({ type: 'interest', sender: req.user._id, receiver: otherId });

    res.json({
      interestSent: !!interestSent,
      hasPending: !!pendingNotification,
      hasAccepted: !!acceptedNotification,
      relationshipStatus: acceptedNotification ? 'friends' : (pendingNotification ? 'pending' : 'none')
    });

  } catch (error) {
    console.error('Error checking notification status:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const MAX_REQUEST_LENGTH = 300;
// What a request says when the sender wrote nothing themself.
const defaultRequest = (sender) => `${sender.firstname} souhaite vous contacter`;

// Updated sendNotification function to prevent duplicates
const sendNotification = async (req, res) => {
  try {
    // senderId used to come straight from the request body, unlike
    // proposeBinome in this same file which correctly uses req.user._id —
    // any authenticated+verified user could forge a 'contact' notification
    // that appears to come from an arbitrary third party (populated with
    // that person's real name/photo) and push it to an arbitrary victim.
    const senderId = req.user._id;
    const { receiverId } = req.body;
    const written = typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (written.length > MAX_REQUEST_LENGTH) {
      return res.status(400).json({ message: `Votre message est trop long (${MAX_REQUEST_LENGTH} caractères maximum).` });
    }

    // Verify sender and receiver exist
    const sender = await UserModel.findById(senderId);
    const receiver = await UserModel.findById(receiverId);

    if (!sender || !receiver) {
      return res.status(404).json({ message: 'Sender or Receiver not found' });
    }
    if (!receiver.isVerified) {
      return res.status(403).json({ message: RECEIVER_NOT_VERIFIED });
    }
    const message = written || defaultRequest(sender);

    // Check if there's already a pending or accepted contact notification between these users
    const existingNotification = await NotificationModel.findOne({
      type: 'contact',
      $or: [
        { sender: senderId, receiver: receiverId, status: { $in: ['pending', 'accepted'] } },
        { sender: receiverId, receiver: senderId, status: { $in: ['pending', 'accepted'] } }
      ]
    });

    if (existingNotification) {
      return res.status(409).json({
        error: 'A notification already exists between these users',
        status: existingNotification.status
      });
    }

    // Create new notification
    const notification = new NotificationModel({
      sender: senderId,
      receiver: receiverId,
      message,
      status: 'pending',
      type: 'contact'
    });

    await notification.save();
    console.log('Notification saved in database:', notification);
    
    // Populate sender info for socket emission
    const populatedNotification = await NotificationModel.findById(notification._id)
      .populate('sender', 'firstname lastname photo');
    const senderPayload = populatedNotification.sender.toObject();
    // Real photo: the receiver is verified (checked above).
    senderPayload.photo = photoUrl(senderPayload.photo);

    // Targeted at the receiver only — every other emit in this file already
    // does this (io.to(...)); this was the one spot still broadcasting to
    // every connected client, leaking this notification's sender/message to
    // users who aren't a party to it.
    const io = getIO();
    io.to(receiverId.toString()).emit('receive_notification', {
      _id: notification._id,
      sender: senderPayload,
      receiverId: receiverId,
      message,
      createdAt: notification.createdAt,
      status: notification.status
    });

    sendPushToUser(receiverId, {
      title: `${senderPayload.firstname} vous a envoyé un message`,
      body: message,
      url: '/app/notifications'
    }).catch(() => {});

    res.status(200).json({
      message: 'Notification sent successfully',
      notification
    });

  } catch (error) {
    console.error('Error sending notification:', error);
    res.status(500).json({
      message: 'Error sending notification',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message
    });
  }
};

// Unverified people can't be invited: they couldn't answer. This tells one of
// them that somebody would like to, without saying who, so they get verified.
const sendInterest = async (req, res) => {
  try {
    const { receiverId } = req.body;
    if (!mongoose.isValidObjectId(receiverId) || String(receiverId) === String(req.user._id)) {
      return res.status(400).json({ message: 'receiverId invalide' });
    }

    const receiver = await UserModel.findOne({ _id: receiverId, role: { $ne: 'admin' }, ...notBlocked() })
      .select('isVerified');
    if (!receiver) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    if (receiver.isVerified) {
      return res.status(409).json({ message: 'Cette personne est maintenant vérifiée : vous pouvez la contacter.' });
    }
    if (await NotificationModel.exists({ type: 'interest', sender: req.user._id, receiver: receiverId })) {
      return res.status(409).json({ message: 'Vous avez déjà signalé votre intérêt à cette personne.' });
    }

    const notification = await NotificationModel.create({
      sender: req.user._id,
      receiver: receiverId,
      message: 'Quelqu\'un souhaite vous contacter. Vérifiez votre profil pour savoir qui.',
      type: 'interest',
      status: 'accepted',
      nameWillBeShown: true
    });

    getIO().to(String(receiverId)).emit('receive_notification', {
      _id: notification._id,
      sender: {},
      receiverId,
      message: notification.message,
      createdAt: notification.createdAt,
      type: notification.type
    });
    sendPushToUser(receiverId, {
      title: 'Quelqu\'un s\'intéresse à votre profil',
      body: notification.message,
      url: '/app/notifications'
    }).catch(() => {});

    // In case they got verified during this request; does nothing otherwise.
    await convertInterests(receiverId);

    res.status(200).json({ message: 'Intérêt envoyé' });
  } catch (error) {
    console.error('Error sending interest:', error);
    res.status(500).json({ message: 'Une erreur est survenue.' });
  }
};

// Propose becoming binômes — the counterpart must separately confirm via
// acceptNotification before the room actually gains an occupant.
const proposeBinome = async (req, res) => {
  try {
    const senderId = req.user._id;
    const { receiverId } = req.body;

    if (!receiverId || !mongoose.isValidObjectId(receiverId)) {
      return res.status(400).json({ message: 'receiverId est requis' });
    }

    const [sender, receiver, room, receiverRoom] = await Promise.all([
      UserModel.findById(senderId),
      UserModel.findById(receiverId),
      RoomModel.findOne({ user_id: senderId }),
      RoomModel.findOne({ user_id: receiverId })
    ]);

    if (!sender || !receiver) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    if (!receiver.isVerified) {
      return res.status(403).json({ message: RECEIVER_NOT_VERIFIED });
    }

    if (!(await haveConversation(senderId, receiverId))) {
      return res.status(403).json({ message: NO_CONVERSATION_MESSAGE });
    }

    if (!room) {
      return res.status(400).json({ message: "Vous devez avoir un logement actif pour proposer un binôme" });
    }

    // The app doesn't merge two households into one — if the other person
    // already has their own active house, one of you needs to archive yours
    // first (from the Archive section) before a binôme proposal makes sense.
    if (receiverRoom) {
      return res.status(409).json({
        message: 'Cette personne a déjà son propre logement actif. Elle doit archiver son logement (ou vous le vôtre) avant de proposer un binôme.'
      });
    }

    const isAlreadyOccupant = room.occupants.some((id) => id.toString() === receiverId);
    if (isAlreadyOccupant) {
      return res.status(409).json({ message: 'Cette personne est déjà votre binôme' });
    }

    if (room.occupants.length >= room.nombreDeColocation) {
      return res.status(409).json({ message: 'Votre colocation est déjà complète' });
    }

    const existingProposal = await NotificationModel.findOne({
      type: 'binome',
      status: 'pending',
      $or: [
        { sender: senderId, receiver: receiverId },
        { sender: receiverId, receiver: senderId }
      ]
    });
    if (existingProposal) {
      return res.status(409).json({ message: 'Une proposition est déjà en cours avec cette personne' });
    }

    const notification = new NotificationModel({
      sender: senderId,
      receiver: receiverId,
      message: `${sender.firstname} vous propose de devenir binômes`,
      type: 'binome',
      roomId: room._id,
      status: 'pending'
    });
    await notification.save();

    const populatedNotification = await NotificationModel.findById(notification._id)
      .populate('sender', 'firstname lastname photo');
    const senderPayload = populatedNotification.sender.toObject();
    // Real photo: the receiver is verified (checked above).
    senderPayload.photo = photoUrl(senderPayload.photo);

    const io = getIO();
    io.to(receiverId.toString()).emit('receive_notification', {
      _id: notification._id,
      sender: senderPayload,
      receiverId,
      message: notification.message,
      createdAt: notification.createdAt,
      status: notification.status,
      type: notification.type
    });

    sendPushToUser(receiverId, {
      title: 'Proposition de binôme',
      body: notification.message,
      url: '/app/notifications'
    }).catch(() => {});

    res.status(200).json({ message: 'Proposition envoyée', notification });
  } catch (error) {
    console.error('Error proposing binome:', error);
    res.status(500).json({ message: 'Erreur lors de la proposition', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Check if users have an existing conversation
const checkExistingConversation = async (req, res) => {
  try {
    const { userId } = req.query;
    const currentUserId = req.user._id;

    // Check if conversation exists between these users using your ChatModel
    const conversation = await ChatModel.findOne({
      $or: [
        { sender: currentUserId, receiver: userId },
        { sender: userId, receiver: currentUserId }
      ]
    });

    res.json({
      hasConversation: !!conversation,
      conversationId: conversation ? conversation._id : null
    });

  } catch (error) {
    console.error('Error checking existing conversation:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
};



const getNotifications = async(req, res) => {
    try {
        // Get the current user ID from the authenticated request
        const userId = req.user._id;
        
        // Find all notifications for this user
        const notifications = await NotificationModel.find({ receiver: userId })
            .populate('sender', 'firstname lastname photo _id')
            .sort({ createdAt: -1 });

        const resolvedNotifications = notifications.map((notification) => {
            const { people, ...plain } = notification.toObject();
            if (plain.type === 'match-people') plain.peopleCount = people?.length ?? 1;
            if (plain.type === 'interest') {
                // Anonymous on purpose: the name must never reach the browser.
                plain.sender = {};
            } else if (plain.sender) {
                plain.sender.photo = photoUrlFor(req.user, plain.sender.photo);
            }
            return plain;
        });

        res.status(200).json(resolvedNotifications);
    } catch (error) {
        console.error('Error fetching notifications:', error);
        res.status(500).json({
            message: 'Error fetching notifications',
            error: process.env.NODE_ENV === 'production' ? undefined : error.message
        });
    }
};

const getUnreadNotificationsCount = async (req, res) => {
    try {
        const userId = req.user._id;
        const count = await NotificationModel.countDocuments({ receiver: userId, isRead: false });
        res.status(200).json({ count });
    } catch (error) {
        console.error('Error counting unread notifications:', error);
        res.status(500).json({ message: 'Error counting unread notifications', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
    }
};

const markAllNotificationsAsRead = async (req, res) => {
    try {
        const userId = req.user._id;
        await NotificationModel.updateMany({ receiver: userId, isRead: false }, { $set: { isRead: true } });
        res.status(200).json({ message: 'Notifications marked as read' });
    } catch (error) {
        console.error('Error marking notifications as read:', error);
        res.status(500).json({ message: 'Error marking notifications as read', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
    }
};


// Handle accepting a notification
const acceptNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const userId = req.user._id; // From your verifytoken middleware

    // Find the notification and verify it belongs to the current user
    const notification = await NotificationModel.findOne({
      _id: notificationId,
      receiver: userId
    });

    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    // Accepting an "interest" would open a chat with its anonymous sender.
    if (notification.type !== 'contact' && notification.type !== 'binome') {
      return res.status(400).json({ message: 'Cette notification ne peut pas être acceptée.' });
    }

    if (notification.type === 'binome') {
      // Land the room mutation before touching the notification's own status,
      // so a failure here (full room, deleted room, etc.) leaves the proposal
      // exactly as it was — still pending, safe to retry — instead of getting
      // marked accepted while the room was never actually updated.
      const room = await RoomModel.findById(notification.roomId);
      if (!room) {
        return res.status(404).json({ message: 'Logement introuvable' });
      }

      const isAlreadyOccupant = room.occupants.some((id) => id.toString() === userId.toString());
      let willBeFull = false;
      let stillIn = [];
      if (!isAlreadyOccupant) {
        if (room.occupants.length >= room.nombreDeColocation) {
          return res.status(409).json({ message: 'Cette colocation est déjà complète' });
        }

        // The accepter must not already own their own active house — the app
        // doesn't reconcile two households into one, so they have to archive
        // their own listing first (see room.Controller's archiveCurrentUserRoom).
        const ownRoom = await RoomModel.findOne({ user_id: userId });
        if (ownRoom) {
          return res.status(409).json({
            message: 'Vous avez déjà un logement actif. Archivez-le avant de rejoindre une autre colocation.'
          });
        }

        // One house at a time: still in another one, they must say they leave it.
        stillIn = await binomeHousesOf(userId, room._id);
        if (stillIn.length > 0 && req.body?.leaveCurrent !== true) {
          return res.status(409).json({ message: STILL_BINOME_MESSAGE, stillIn });
        }

        const newOccupantCount = room.occupants.length + 1;
        willBeFull = newOccupantCount >= room.nombreDeColocation;

        // Targeted update instead of fetch+save: save() re-validates the whole
        // document, including unrelated legacy fields that may predate current
        // validation rules (e.g. an old room's disponibilite date).
        await RoomModel.findByIdAndUpdate(room._id, {
          $push: { occupants: userId },
          $set: {
            currentOccupants: newOccupantCount,
            ...(willBeFull ? { lastOwner: room.user_id } : {})
          },
          ...(willBeFull ? { $unset: { user_id: '' } } : {})
        });
        for (const house of stillIn) await leaveHouse(house._id, userId);
        await recordColocation({ ...room.toObject(), occupants: [...room.occupants, userId] }, userId);

        // The room's owner isn't part of this request/response cycle, so the
        // only way they learn their listing just got archived is a
        // notification — same reasoning as the binome-accepted one below.
        if (willBeFull && room.user_id) {
          const archiveNotification = new NotificationModel({
            sender: userId,
            receiver: room.user_id,
            message: 'Votre colocation est complète ! Votre logement a été archivé automatiquement.',
            type: 'house-archived',
            status: 'accepted'
          });
          await archiveNotification.save();

          const io = getIO();
          io.to(room.user_id.toString()).emit('receive_notification', {
            _id: archiveNotification._id,
            sender: { _id: userId },
            receiverId: room.user_id,
            message: archiveNotification.message,
            createdAt: archiveNotification.createdAt,
            type: 'house-archived'
          });

          sendPushToUser(room.user_id, {
            title: 'Colocation complète',
            body: archiveNotification.message,
            url: '/app/notifications'
          }).catch(() => {});
        }
      }

      notification.isRead = true;
      notification.status = 'accepted';
      await notification.save();

      // Let the original proposer know their request was accepted — they
      // have no other way of finding out short of noticing the binome
      // status change on their own.
      const accepter = await UserModel.findById(userId).select('firstname photo');
      const confirmationNotification = new NotificationModel({
        sender: userId,
        receiver: notification.sender,
        // Unlike contact-accepted below, these two were already chatting
        // before one proposed binôme — "go to chat and start discussing"
        // would be telling them to do something they've already been doing.
        message: `${accepter?.firstname ?? 'Votre binôme'} a accepté votre demande de colocation !`,
        type: 'binome-accepted',
        status: 'accepted'
      });
      await confirmationNotification.save();

      const io = getIO();
      io.to(notification.sender.toString()).emit('receive_notification', {
        _id: confirmationNotification._id,
        sender: { _id: userId, firstname: accepter?.firstname, photo: await photoUrlForUser(notification.sender, accepter?.photo) },
        receiverId: notification.sender,
        message: confirmationNotification.message,
        createdAt: confirmationNotification.createdAt,
        type: 'binome-accepted'
      });

      sendPushToUser(notification.sender, {
        title: 'Proposition acceptée',
        body: confirmationNotification.message,
        url: '/app/notifications'
      }).catch(() => {});

      return res.status(200).json({
        message: 'Vous êtes maintenant binômes !',
        notification,
        becameBinome: true,
        roomNowFull: willBeFull
      });
    }

    // Mark the notification as accepted/read
    notification.isRead = true;
    notification.status = 'accepted'; // Add a status field if you don't have one
    await notification.save();

    // Create a new conversation between the users or find an existing one
    let conversation = await ChatModel.findOne({
      $or: [
        { sender: userId, receiver: notification.sender },
        { sender: notification.sender, receiver: userId }
      ]
    });

    if (!conversation) {
      // Starts with what the sender wrote in the request, already read here.
      const sender = await UserModel.findById(notification.sender).select('firstname').lean();
      if (sender && notification.message !== defaultRequest(sender)) {
        await ChatModel.create({
          sender: notification.sender,
          receiver: userId,
          message: notification.message,
          createdAt: notification.createdAt,
          isRead: true
        });
      }

      // Create a new conversation record (initial welcome message)
      conversation = new ChatModel({
        sender: userId,
        receiver: notification.sender,
        message: "Bonjour ! J'ai accepté votre demande de contact."
      });

      await conversation.save();
    }
    await recordContact(userId, notification.sender);

    // Let the original sender know their contact request was accepted — same
    // reasoning as the binome-accepted notification above: they have no
    // other way of finding out.
    const accepterUser = await UserModel.findById(userId).select('firstname photo');
    const contactAcceptedNotification = new NotificationModel({
      sender: userId,
      receiver: notification.sender,
      message: `${accepterUser?.firstname ?? 'Cette personne'} a accepté votre demande de contact ! Vous pouvez aller dans l'espace chat et commencer à discuter.`,
      type: 'contact-accepted',
      status: 'accepted'
    });
    await contactAcceptedNotification.save();

    const ioForContact = getIO();
    ioForContact.to(notification.sender.toString()).emit('receive_notification', {
      _id: contactAcceptedNotification._id,
      sender: { _id: userId, firstname: accepterUser?.firstname, photo: await photoUrlForUser(notification.sender, accepterUser?.photo) },
      receiverId: notification.sender,
      message: contactAcceptedNotification.message,
      createdAt: contactAcceptedNotification.createdAt,
      type: 'contact-accepted'
    });

    sendPushToUser(notification.sender, {
      title: 'Demande de contact acceptée',
      body: contactAcceptedNotification.message,
      url: '/app/notifications'
    }).catch(() => {});

    // Return the conversation for frontend redirect
    res.status(200).json({
      message: 'Notification accepted successfully',
      notification,
      conversationId: conversation._id
    });

  } catch (error) {
    console.error('Error accepting notification:', error);
    res.status(500).json({
      message: 'Error accepting notification',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message
    });
  }
};
  
  // Handle refusing a notification
  const refuseNotification = async (req, res) => {
        try {
      const { notificationId } = req.params;
      const userId = req.user._id; // Assuming your verifytoken middleware adds user to req
  
      // Find the notification and verify it belongs to the current user
      const notification = await NotificationModel.findOne({
        _id: notificationId,
        receiver: userId
      });
  
      if (!notification) {
        return res.status(404).json({ message: 'Notification not found' });
      }

      // Delete the original pending notification. Before telling the sender:
      // their page reloads the status at once and must not still find it.
      await NotificationModel.deleteOne({ _id: notificationId });

      // Only an actual pending request (contact/binome) being turned down
      // notifies the original sender — dismissing a purely informational
      // notification (alert, binome-accepted) isn't "rejecting" anyone.
      if (notification.type === 'contact' || notification.type === 'binome') {
        const rejecter = await UserModel.findById(userId).select('firstname photo');
        const message = notification.type === 'binome'
          ? `${rejecter?.firstname ?? 'Cette personne'} a refusé votre demande de colocation.`
          : `${rejecter?.firstname ?? 'Cette personne'} a refusé votre demande de contact.`;

        const rejectionNotification = new NotificationModel({
          sender: userId,
          receiver: notification.sender,
          message,
          type: 'rejected',
          status: 'refused'
        });
        await rejectionNotification.save();

        const io = getIO();
        io.to(notification.sender.toString()).emit('receive_notification', {
          _id: rejectionNotification._id,
          sender: { _id: userId, firstname: rejecter?.firstname, photo: await photoUrlForUser(notification.sender, rejecter?.photo) },
          receiverId: notification.sender,
          message,
          createdAt: rejectionNotification.createdAt,
          type: 'rejected'
        });

        sendPushToUser(notification.sender, {
          title: 'Demande refusée',
          body: message,
          url: '/app/notifications'
        }).catch(() => {});
      }

      res.status(200).json({
        message: 'Notification refused successfully'
      });
  
    } catch (error) {
      console.error('Error refusing notification:', error);
      res.status(500).json({
        message: 'Error refusing notification',
        error: process.env.NODE_ENV === 'production' ? undefined : error.message
      });
    }
  };


  // Delete a notification
const deleteNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const userId = req.user._id; // From your verifyToken middleware

    // Find the notification and verify it belongs to the current user
    const notification = await NotificationModel.findOne({
      _id: notificationId,
      receiver: userId
    });

    if (!notification) {
      return res.status(404).json({ message: 'Notification not found' });
    }

    // Delete the notification
    await NotificationModel.findByIdAndDelete(notificationId);

    res.status(200).json({ message: 'Notification deleted successfully' });
  } catch (error) {
    console.error('Error deleting notification:', error);
    res.status(500).json({
      message: 'Error deleting notification',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message
    });
  }
};


module.exports = { sendNotification,sendInterest,getNotifications,acceptNotification,refuseNotification,deleteNotification,
  checkNotificationStatus,checkExistingConversation,proposeBinome,getUnreadNotificationsCount,markAllNotificationsAsRead }