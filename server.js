const express = require("express");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const session = require("express-session");
const { Server } = require("socket.io");

const app = express();

let server;

if (process.env.RENDER) {
    const http = require("http");
    server = http.createServer(app);
} else {
    server = https.createServer({
        key: fs.readFileSync(path.join(__dirname, "meevo-key.pem")),
        cert: fs.readFileSync(path.join(__dirname, "meevo-cert.pem"))
    }, app);
}
const io = new Server(server);

app.use(express.json());

const sessionMiddleware = session({
    secret: crypto.randomBytes(32).toString("hex"),
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: process.env.RENDER ? "auto" : true,
        sameSite: "lax",
        maxAge: 24 * 60 * 60 * 1000
    }
});

app.use(sessionMiddleware);
app.use(express.static(path.join(__dirname, "public")));

const usersFile = path.join(__dirname, "users.json");

if (!fs.existsSync(usersFile)) {
    fs.writeFileSync(usersFile, "[]");
}

function getUsers() {
    return JSON.parse(fs.readFileSync(usersFile, "utf8"));
}

function saveUsers(users) {
    fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));
}

app.post("/api/signup", async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password ||
            username.trim().length < 3 ||
            password.length < 8) {
            return res.status(400).json({
                message: "Username must be 3+ characters and password 8+ characters."
            });
        }

        const users = getUsers();
        const name = username.trim().toLowerCase();

        if (users.some(user => user.username === name)) {
            return res.status(409).json({
                message: "Username already exists."
            });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const user = {
            id: crypto.randomUUID(),
            username: name,
            password: hashedPassword
        };

        users.push(user);
        saveUsers(users);

        req.session.userId = user.id;

        res.json({
            message: "Account created successfully!",
            username: user.username
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Server error." });
    }
});

app.post("/api/login", async (req, res) => {
    try {
        const { username, password } = req.body;

        if (!username || !password) {
            return res.status(400).json({
                message: "Enter username and password."
            });
        }

        const users = getUsers();
        const name = username.trim().toLowerCase();

        const user = users.find(item => item.username === name);

        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({
                message: "Incorrect username or password."
            });
        }

        req.session.userId = user.id;

        res.json({
            message: "Login successful!",
            username: user.username
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Server error." });
    }
});

app.get("/api/me", (req, res) => {
    const user = getUsers().find(item =>
        item.id === req.session.userId
    );

    if (!user) {
        return res.status(401).json({ message: "Not logged in." });
    }

    res.json({ username: user.username });
});

app.post("/api/logout", (req, res) => {
    req.session.destroy(() => {
        res.json({ message: "Logged out successfully." });
    });
});
app.get("/api/profile", (req, res) => {
    const user = getUsers().find(item =>
        item.id === req.session.userId
    );

    if (!user) {
        return res.status(401).json({
            message: "Please login first."
        });
    }

    res.json({
        username: user.username,
        displayName: user.displayName || user.username,
        bio: user.bio || ""
    });
});

app.put("/api/profile", (req, res) => {
    const users = getUsers();

    const user = users.find(item =>
        item.id === req.session.userId
    );

    if (!user) {
        return res.status(401).json({
            message: "Please login first."
        });
    }

    const displayName = String(req.body.displayName || "").trim();
    const bio = String(req.body.bio || "").trim();

    if (displayName.length > 40 || bio.length > 160) {
        return res.status(400).json({
            message: "Profile text is too long."
        });
    }

    user.displayName = displayName || user.username;
    user.bio = bio;

    saveUsers(users);

    res.json({
        message: "Profile updated successfully!",
        displayName: user.displayName,
        bio: user.bio
    });
});
io.engine.use(sessionMiddleware);

io.use((socket, next) => {
    if (!socket.request.session?.userId) {
        return next(new Error("Please login first."));
    }
    next();
});

let waitingUsers = [];
let partners = {};
function getOnlineUsers() {
    return io.sockets.sockets.size;
}

function broadcastOnlineUsers() {
    io.emit("online-users", getOnlineUsers());
}
function removeUser(socket) {
    waitingUsers = waitingUsers.filter(id => id !== socket.id);

    const partnerId = partners[socket.id];

    if (partnerId) {
        io.to(partnerId).emit("partner-left");
        delete partners[partnerId];
        delete partners[socket.id];
    }
}

function findPartner(socket) {
    removeUser(socket);

    const partnerId = waitingUsers.shift();

    if (!partnerId || !io.sockets.sockets.has(partnerId)) {
        waitingUsers.push(socket.id);
        socket.emit("waiting");
        return;
    }

    partners[socket.id] = partnerId;
    partners[partnerId] = socket.id;

    io.to(socket.id).emit("matched", { initiator: true });
    io.to(partnerId).emit("matched", { initiator: false });
}

io.on("connection", socket => {
    console.log("MEEVO connected:", socket.id);
broadcastOnlineUsers();
    socket.on("find-partner", () => findPartner(socket));

    socket.on("offer", data => {
        const partner = partners[socket.id];
        if (partner) io.to(partner).emit("offer", data);
    });

    socket.on("answer", data => {
        const partner = partners[socket.id];
        if (partner) io.to(partner).emit("answer", data);
    });

    socket.on("ice-candidate", data => {
        const partner = partners[socket.id];
        if (partner) io.to(partner).emit("ice-candidate", data);
    });

    socket.on("chat-message", message => {
        const partner = partners[socket.id];
        if (!partner) return;

        const text = String(message || "").trim().slice(0, 500);
        if (text) io.to(partner).emit("chat-message", text);
    });

    socket.on("next", () => findPartner(socket));

    socket.on("disconnect", () => {
        removeUser(socket);
        broadcastOnlineUsers();
        console.log("MEEVO disconnected:", socket.id);
    });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
    console.log(`MEEVO running on port ${PORT}`);
});
