const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");
const serviceAccount = require("./serviceAccountKey.json");

initializeApp({
    credential: cert(serviceAccount)
});

const db = getFirestore();
const messaging = getMessaging();
const APPS_COLLECTION = "artifacts/halalink-cloud-app/public/data/applications";

// Cache previous states in memory so restarting the worker does not re-send old alerts
const previousStateByUid = new Map();

console.log("HalaLink Push Notification Worker started (100% Free Spark Mode)...");
console.log(`Watching Firestore collection: ${APPS_COLLECTION}`);

db.collection(APPS_COLLECTION).onSnapshot(
    (snapshot) => {
        snapshot.docChanges().forEach(async (change) => {
            const uid = change.doc.id;
            const after = change.doc.data();

            if (change.type === "added") {
                previousStateByUid.set(uid, JSON.parse(JSON.stringify(after)));
                return;
            }

            if (change.type === "removed") {
                previousStateByUid.delete(uid);
                return;
            }

            const before = previousStateByUid.get(uid);
            previousStateByUid.set(uid, JSON.parse(JSON.stringify(after)));

            if (!before || !after) return;

            // Collect valid FCM tokens saved by the applicant's mobile device(s)
            const tokens = Array.isArray(after.fcmTokens)
                ? after.fcmTokens.filter((t) => typeof t === "string" && t.length > 10)
                : [];

            if (tokens.length === 0) return;

            let title = "";
            let body = "";
            let targetScreen = "home";

            // 1. Check for a new incoming message from the Accreditor
            const oldMsgs = Array.isArray(before.messages) ? before.messages : [];
            const newMsgs = Array.isArray(after.messages) ? after.messages : [];
            if (newMsgs.length > oldMsgs.length) {
                const latest = newMsgs[newMsgs.length - 1];
                if (latest && latest.me === false) {
                    title = "New Message from HalaLink Accreditor";
                    body = String(latest.text || "You have a new message.").slice(0, 140);
                    targetScreen = "messages";
                }
            }

            // 2. Check for Document Verification updates (Approved or Request Fix)
            if (!title) {
                const oldDocs = Array.isArray(before.docs) ? before.docs : [];
                const newDocs = Array.isArray(after.docs) ? after.docs : [];
                for (let i = 0; i < newDocs.length; i++) {
                    const prevDoc = oldDocs[i] || {};
                    const currDoc = newDocs[i] || {};
                    if (prevDoc.state !== currDoc.state) {
                        if (currDoc.state === "fix") {
                            title = `Action Required: ${currDoc.name}`;
                            body = currDoc.note || "Accreditor requested a document update.";
                            targetScreen = "docs";
                            break;
                        } else if (currDoc.state === "ok") {
                            title = `Document Verified: ${currDoc.name}`;
                            body = "Your compliance document has been approved.";
                            targetScreen = "docs";
                            break;
                        }
                    }
                }
            }

            // 3. Check for Stage / Audit / Lab / Fatwa progression
            if (!title && before.stage !== after.stage) {
                title = "Halal Application Status Updated";
                body = `Current Stage: ${after.stage}`;
                targetScreen = after.certPaid ? "cert" : "home";
            }

            if (!title) return;

            try {
                console.log(`[PUSH] Sending "${title}" to ${after.company || uid}...`);
                const response = await messaging.sendEachForMulticast({
                    tokens,
                    notification: { title, body },
                    data: {
                        screen: targetScreen,
                        appRef: String(after.ref || "")
                    },
                    android: {
                        priority: "high",
                        notification: {
                            channelId: "halalink_alerts",
                            icon: "ic_stat_halalink",
                            color: "#1E6B52",
                            sound: "default",
                            defaultVibrateTimings: true
                        }
                    },
                    apns: {
                        headers: { "apns-priority": "10" },
                        payload: {
                            aps: {
                                sound: "default",
                                badge: 1
                            }
                        }
                    }
                });

                console.log(
                    `[PUSH] Delivered: ${response.successCount}/${tokens.length}`
                );

                // Automatically remove expired/invalid tokens
                const validTokens = [];
                response.responses.forEach((resp, idx) => {
                    if (resp.success) {
                        validTokens.push(tokens[idx]);
                    } else {
                        const code = resp.error && resp.error.code;
                        if (
                            code !== "messaging/invalid-registration-token" &&
                            code !== "messaging/registration-token-not-registered"
                        ) {
                            validTokens.push(tokens[idx]);
                        }
                    }
                });

                if (validTokens.length !== tokens.length) {
                    await change.doc.ref.update({ fcmTokens: validTokens });
                }
            } catch (err) {
                console.error("[PUSH ERROR]", err.message);
            }
        });
    },
    (err) => {
        console.error("[FIRESTORE LISTENER ERROR]", err.message);
    }
);
