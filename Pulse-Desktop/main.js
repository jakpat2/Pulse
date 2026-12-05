const { app, BrowserWindow, dialog, Menu, globalShortcut, shell, net, session, utilityProcess, Tray, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const packageJson = require('./package.json');
const log = require('electron-log');

// 1. Determine the paths safely for Windows (portable) and Linux (portable AppImage)
function resolveUserDataDir() {
    if (process.platform === 'linux' && process.env.APPIMAGE) {
        return path.join(path.dirname(process.env.APPIMAGE), 'Pulse');
    }

    const baseDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
    return path.join(baseDir, 'Pulse');
}

// 2. Function to verify write permissions
function verifyWriteAccess(dir) {
    try {
        // Ensure the directory exists first
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        // Attempt to create a hidden test file to check write capability
        const testFile = path.join(dir, '.write_test');
        fs.writeFileSync(testFile, 'test');
        fs.unlinkSync(testFile); // Clean up the test file
        return true;
    } catch (err) {
        return false;
    }
}

// 3. Perform the check
const customUserData = resolveUserDataDir();

if (!verifyWriteAccess(customUserData)) {
    dialog.showErrorBox(
        'Permission Denied',
        'Pulse cannot save its settings because it does not have write access to its data folder. ' +
        'Please move the application to a folder where you have full permissions.'
    );
    app.quit();
    process.exit(1);
}

// 4. Set paths before initializing electron-store and electron-log
app.setPath('userData', customUserData);

const Store = require('electron-store').default;
const store = new Store({
    cwd: customUserData,
    name: 'config'
});

//LOG & ERROR
Object.assign(console, log.functions);
log.variables.process = 'main';
log.transports.file.maxSize = 5 * 1024 * 1024; // 5MB limit
log.transports.file.getFile(); // Ensures the file is initialized
log.transports.file.level = 'info';
log.info(`Starting Pulse v${packageJson.version} (${process.platform}/${process.arch}) with userData: ${customUserData}`);

function handleFatalError(error) {
    log.error('FATAL ERROR:', error);
    dialog.showErrorBox(
        'Pulse Critical Error', 
        'Pulse has encountered a fatal error and needs to restart. If this keeps happening, please check your log file.'
    );
    quitApp(); // Cleanly shut down the app
}

log.errorHandler.startCatching({
  showDialog: false,
  onError: (error) => {
    log.error('Uncaught Exception:', error);
    handleFatalError(error);
  }
});

// --- GLOBAL VARIABLES ---
let win;
let widgetWindow = null;
let serverProcess;
let tray = null;
let isTrayEnabled = false;
let isWidgetClickThrough = false;
const isLinux = process.platform === 'linux';

function showLinuxWindowMenuHint(parentWindow, featureName) {
    dialog.showMessageBox(parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined, {
        type: 'info',
        title: `${featureName} on Linux`,
        message: `${featureName} is not supported reliably by the app on Linux.`,
        detail: 'Press Alt+F3 (or use your window manager / title bar menu) to adjust window options.',
        buttons: ['OK']
    });
}

function applyClickThroughToWidget(widget, enabled) {
    if (!widget || widget.isDestroyed()) return;
    widget.setIgnoreMouseEvents(enabled, { forward: true });
}

function setWidgetsClickThrough(enabled) {
    isWidgetClickThrough = enabled;
    activeWidgets.forEach((w) => applyClickThroughToWidget(w, isWidgetClickThrough));
}

// Ensure only one instance of the app runs at a time
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    quitApp(); // Quit if another instance is already running
} else {
    // Handle the event if a second instance tries to launch
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        if (win) {
            if (win.isMinimized()) win.restore();
            win.focus();
        }
    });
}

function clearCache() {
    session.defaultSession.clearCache().then(() => {
        console.log('Cache cleared successfully.');
    });
}

// Function to manually check for updates via GitHub API
async function checkForUpdates() {
    try {
        const response = await net.fetch('https://api.github.com/repos/jakpat2/Pulse/releases/latest');
        
        if (!response.ok) return;

        const data = await response.json();
        const latestVersion = data.tag_name.replace('v', ''); 
        const currentVersion = app.getVersion();

        // Simple version comparison
        if (latestVersion !== currentVersion) {
            const { response: action } = await dialog.showMessageBox({
                type: 'info',
                title: 'Update Available',
                message: `A new version (${latestVersion}) is available.\nCurrent version: ${packageJson.version}`,
                detail: 'Would you like to visit the release page to download it?',
                buttons: ['Download Now', 'Later']
            });

            if (action === 0) {
                shell.openExternal(data.html_url);
            }
            log.info(`Update available: current=${currentVersion}, latest=${latestVersion}`);
        }
    } catch (error) {
        console.error('Failed to check for updates:', error);
        log.warn('Update check failed:', error?.message || error);
    }
}

function getSafeWindowBounds() {
    const defaults = { width: 1280, height: 720 };
    const saved = store.get('windowBounds');
    if (!saved || typeof saved.width !== 'number' || typeof saved.height !== 'number') {
        return defaults;
    }

    const width = Math.max(400, saved.width);
    const height = Math.max(300, saved.height);

    if (typeof saved.x === 'number' && typeof saved.y === 'number') {
        const visible = screen.getAllDisplays().some(({ workArea }) =>
            saved.x < workArea.x + workArea.width - 100 &&
            saved.x + width > workArea.x + 100 &&
            saved.y < workArea.y + workArea.height - 100 &&
            saved.y + height > workArea.y + 50
        );
        if (visible) {
            return { x: saved.x, y: saved.y, width, height };
        }
    }

    return { width, height };
}

let boundsSaveTimer;
function saveWindowBounds({ immediate = false } = {}) {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;

    const persist = () => {
        if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
        try {
            const bounds = win.getBounds();
            store.set('windowBounds', bounds);
        } catch (err) {
            log.warn('Failed to save window bounds:', err);
        }
    };

    clearTimeout(boundsSaveTimer);
    if (immediate) {
        persist();
    } else {
        boundsSaveTimer = setTimeout(persist, 1500);
    }
}

    // Application Menu Structure
    const menuTemplate = [
        {
            label: 'App Menu',
            submenu: [
                {
                    label: 'Home',
                    click: () => { win.loadURL('https://pulse.jakpat.dev/'); }
                },
                {
                    label: 'Fullscreen',
                    role: 'togglefullscreen'
                },
                {
                    label: 'Reload',
                    role: 'reload'
                },
                {
                label: 'Always on Top',
                type: 'checkbox',
                checked: isLinux ? false : store.get('alwaysOnTop', false),
                click: (menuItem) => {
                if (isLinux) {
                    menuItem.checked = false;
                    showLinuxWindowMenuHint(win, 'Always on Top');
                    return;
                }

                const isAlwaysOnTop = menuItem.checked;
                store.set('alwaysOnTop', isAlwaysOnTop);
                if (win && !win.isDestroyed()) {
                    win.setAlwaysOnTop(isAlwaysOnTop);
                }
                }
                },
                { 
                label: 'Enable Tray Icon', 
                type: 'checkbox', 
                checked: false, 
                click: (item) => toggleTray(item.checked) 
                },
                {
                label: 'Start Minimized to Tray',
                type: 'checkbox',
                checked: store.get('startMinimized', false),
                    click: (menuItem) => {
                        store.set('startMinimized', menuItem.checked);
                    }
                }
            ]
        },
        {
        label: 'Widgets',
        submenu: [
            { label: 'Open Widget', click: openWidget },
            {
            label: 'Click-Through Widgets (Lock)',
            type: 'checkbox',
            checked: false,
            click: (item) => setWidgetsClickThrough(item.checked)
            },
            {
            label: 'Close All Widgets',
            click: () => activeWidgets.forEach(w => w.close())
            }
        ]
},
        {
            label: 'Pulse',
            submenu: [
                {
                    label: 'About Pulse',
                    click: () => {
                        dialog.showMessageBox({
                            type: 'info',
                            title: 'About Pulse',
                            message: `Pulse v${packageJson.version}`,
                            detail: 'The premium, all-in-one suite for synchronized lyrics, visualizers, and stream widgets. Featuring both a native desktop application and full compatibility with the Tuna OBS plugin.\n\nMade by jakpat.',
                            buttons: ['GitHub', 'jakpat', 'OK']
                        }).then((result) => {
                            if (result.response === 0) {
                                shell.openExternal('https://github.com/jakpat2/Pulse');
                            }
                            if (result.response === 1) {
                                shell.openExternal('https://jakpat.dev');
                            }
                        });
                    }
                },
                {
                    label: 'Check for Updates',
                    click: () => { checkForUpdates(); }
                },
                { label: 'Open Log File',
                click: () => { shell.openPath(log.transports.file.getFile().path); }
                },
                { type: 'separator' },
                { label: 'Quit', 
                click: () => {
                    isTrayEnabled = false; // Force flag to false to bypass the hide logic
                quitApp();
                }}
            ]
        }
    ];

// --- TRAY LOGIC ---
function updateTrayMenu() {
    if (!tray) return;
    const isVisible = win && !win.isDestroyed() ? win.isVisible() : false;
    
    const contextMenu = Menu.buildFromTemplate([
        { 
            label: isVisible ? 'Hide Pulse' : 'Show Pulse', 
            click: () => { isVisible ? win.hide() : win.show(); } 
        },
        { 
            label: 'Enable Tray Icon', 
            type: 'checkbox', 
            checked: !!tray, // Reflects actual tray existence
            click: (item) => toggleTray(item.checked) 
        },
        { type: 'separator' },
        { label: 'Quit', 
        click: () => {
        isTrayEnabled = false; // Force flag to false to bypass the hide logic
        quitApp();
    } 
}
    ]);
    tray.setContextMenu(contextMenu);
}

function updateAppMenu() {
    const trayMenuItem = menuTemplate[0].submenu.find(item => item.label === 'Enable Tray Icon');
    const topMenuItem = menuTemplate[0].submenu.find(item => item.label === 'Always on Top');
    const startMinItem = menuTemplate[0].submenu.find(item => item.label === 'Start Minimized to Tray');

    if (trayMenuItem) {
        trayMenuItem.checked = !!tray;
    }
    if (topMenuItem) {
        topMenuItem.checked = store.get('alwaysOnTop', false);
    }
    if (startMinItem) {
        startMinItem.checked = store.get('startMinimized', false);
    }

    const menu = Menu.buildFromTemplate(menuTemplate);
    Menu.setApplicationMenu(menu);
}

function toggleTray(enabled) {
    store.set('isTrayEnabled', enabled);
    isTrayEnabled = enabled;

    if (enabled && !tray) {
        tray = new Tray(path.join(__dirname, 'icon.png'));
        updateTrayMenu();
    } else if (!enabled && tray) {
        tray.destroy();
        tray = null;
        if (win && !win.isDestroyed() && !win.isVisible()) {
            win.show();
            win.focus();
        }
    }

    updateAppMenu();
}

// --- WIDGET LOGIC ---
const activeWidgets = new Set();

function openWidget() {
    // Force the check against the main window (win), not the focused one
    const mainURL = new URL(win.webContents.getURL());
    
    // Check if the main window is on the home page
    const isHome = mainURL.origin === 'https://pulse.jakpat.dev' && 
                   (mainURL.pathname === '/' || mainURL.pathname === '/index.html');

    if (isHome) {
        dialog.showMessageBox({
            type: 'info',
            title: 'Action Denied',
            message: "You can't open the Home page as a Widget.",
            buttons: ['OK']
        });
        return;
    }
    
    let widget = new BrowserWindow({
    icon: path.join(__dirname, 'icon.png'),
    title: "Pulse",
    width: 600, height: 350,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    webPreferences: {
    nodeIntegration: false,
    contextIsolation: true,
    backgroundThrottling: false,
    spellcheck: false,
      devTools: false
    }
});

    widget.loadURL(win.webContents.getURL());

let isTransparent = false;
let isWidgetAlwaysOnTop = !isLinux;

const widgetContextMenu = Menu.buildFromTemplate([
    { label: 'Close Widget', click: () => { widget.close(); } },
    { type: 'separator' },
    { label: 'Reload', click: () => { widget.reload(); } },
    { type: 'separator' },
    {
        label: 'Always on Top',
        type: 'checkbox',
        checked: isWidgetAlwaysOnTop,
        click: (menuItem) => {
            if (isLinux) {
                menuItem.checked = false;
                showLinuxWindowMenuHint(widget, 'Always on Top');
                return;
            }
            isWidgetAlwaysOnTop = menuItem.checked;
            widget.setAlwaysOnTop(isWidgetAlwaysOnTop);
        }
    },
    {
    label: 'Toggle Transparency',
    type: 'checkbox',
    checked: false,
        click: (menuItem) => {
            if (isLinux) {
            menuItem.checked = false;
            showLinuxWindowMenuHint(widget, 'Transparency');
            return;
            }

        isTransparent = !isTransparent;
        menuItem.checked = isTransparent;
        widget.setOpacity(isTransparent ? 0.7 : 1.0);
        }
    },
    { type: 'separator' },
    { label: 'Small (300x200)', click: () => widget.setSize(300, 200) },
    { label: 'Medium (600x400)', click: () => widget.setSize(600, 400) },
    { label: 'Large (900x600)', click: () => widget.setSize(900, 600) },
]);

    // Prevent default system menu and show custom one
    widget.on('system-context-menu', (event, point) => {
        event.preventDefault();
        widgetContextMenu.popup({
            window: widget,
            x: point?.x,
            y: point?.y
        });
    });

    // fallback for web content right-clicks when not dragging
    widget.webContents.on('context-menu', (event, params) => {
        event.preventDefault();
        widgetContextMenu.popup({
            window: widget,
            x: params.x,
            y: params.y
        });
    });

    // Handle dynamic sizing and dragging
    widget.webContents.on('did-finish-load', async () => {
    const dims = await widget.webContents.executeJavaScript(`
        (function() {
            // Target the first child of the body, which usually contains the UI
            const target = document.body.firstElementChild || document.body;
            const rect = target.getBoundingClientRect();
            
            return {
                width: Math.ceil(rect.width),
                height: Math.ceil(rect.height)
            };
        })()
    `);

    // Apply the dimensions directly
    widget.setSize(dims.width, dims.height);


        // Set Constraints
        const MAX_W = 900, MAX_H = 600;
        const MIN_W = 300, MIN_H = 200;
        
        const targetW = Math.min(Math.max(dims.width, MIN_W), MAX_W);
        const targetH = Math.min(Math.max(dims.height, MIN_H), MAX_H);

        // Apply size and drag style
        widget.setSize(targetW, targetH);
        widget.webContents.executeJavaScript(`
            document.body.style.webkitAppRegion = 'drag';
            document.body.style.overflow = 'hidden'; // Prevents scrollbars from appearing
        `);
    });

    activeWidgets.add(widget);
    applyClickThroughToWidget(widget, isWidgetClickThrough);
    widget.on('closed', () => activeWidgets.delete(widget));

    log.info(`Opened widget for ${mainURL.href} (active: ${activeWidgets.size})`);
widget.on('closed', () => {
    activeWidgets.delete(widget);
    log.info(`Closed widget (active: ${activeWidgets.size})`);
});
}

// --- APP LIFECYCLE ---
app.whenReady().then(() => {
    // Load Settings
    const trayEnabled = store.get('isTrayEnabled', false);
    const alwaysOnTop = store.get('alwaysOnTop', false);

    // Offload the server to a separate process (the "Worker")
serverProcess = utilityProcess.fork(path.join(__dirname, 'server.js'));

serverProcess.on('message', (msg) => {
    if (msg.type === 'LOG') {
        // Use the level passed from the server
        const logMethod = log[msg.level] || log.info;
        logMethod(`[${msg.component}] ${msg.message}`);
    } else if (msg.type === 'CRITICAL_ERROR') {
        log.error('Server process error:', msg.message);
        dialog.showErrorBox('Pulse Server Error', msg.message);
    }
});

    // Listen for the process exit to ensure no zombie processes
    serverProcess.on('exit', (code) => {
    const level = code === 0 ? 'info' : 'warn';
    log[level](`Server process exited with code ${code}`);
    });

    // ESC shortcut to disable fullscreen
    globalShortcut.register('Esc', () => {
        if (win && win.isFullScreen()) {
            win.setFullScreen(false);
        }
    });

    // Create the main window
const startMinimized = store.get('startMinimized', false);
const shouldStartHidden = startMinimized && trayEnabled;
const initialBounds = getSafeWindowBounds();

win = new BrowserWindow({
    ...initialBounds,
    show: !shouldStartHidden,
    icon: path.join(__dirname, 'icon.png'),
    title: "Pulse",
    webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: true,
        spellcheck: false,
        devTools: false
    }
});

win.on('resize', () => saveWindowBounds());
win.on('move', () => saveWindowBounds());
win.on('blur', () => saveWindowBounds({ immediate: true }));

win.setAlwaysOnTop(alwaysOnTop);
toggleTray(trayEnabled);

if (startMinimized && tray) {
    win.hide();
} else if (!win.isVisible()) {
    win.show();
}

    // Listen to visibility changes to update the tray menu dynamically
    win.on('show', updateTrayMenu);
    win.on('hide', updateTrayMenu);

    win.on('close', (event) => {
        saveWindowBounds({ immediate: true });
    if (isTrayEnabled) {
        // If tray is enabled, just hide the window to background
        event.preventDefault();
        win.hide();
    } else {
        // If tray is NOT enabled, perform full cleanup and quit
        quitApp();
    }
});

    // DEV TOOLS (Comment out when not using. And when using comment out devTools in BrowserWindow.)
   // win.webContents.openDevTools();
    //
    
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);

    // Check if the URL is for pulse.jakpat.dev domain and doesn't already have the mode
    if (url.origin === 'https://pulse.jakpat.dev' && !url.searchParams.has('mode')) {
        url.searchParams.append('mode', 'pulse');
        callback({ redirectURL: url.toString() });
    } else {
        callback({}); // Proceed without changes
    }
});

    // Logic to handle the cursor auto-hide
win.webContents.on('did-finish-load', () => {
    win.webContents.executeJavaScript(`
        let idleTimer;
        const IDLE_TIMEOUT = 5000; // 5 seconds

        function showCursor() {
            document.body.style.cursor = 'auto';
            clearTimeout(idleTimer);
            idleTimer = setTimeout(hideCursor, IDLE_TIMEOUT);
        }

        function hideCursor() {
            document.body.style.cursor = 'none';
        }

        // Listen for mouse movement to reset the timer
        document.addEventListener('mousemove', showCursor, { capture: true });
        
        // Initialize
        showCursor();
    `);
});

    const menu = Menu.buildFromTemplate(menuTemplate);
    Menu.setApplicationMenu(menu);

    // Load the home URL
    win.loadURL('https://pulse.jakpat.dev/');

    win.webContents.on('did-fail-load', (event, code, desc) => {
    win.loadFile('offline.html');
    log.warn(`Main window failed to load (${code}: ${desc}); loading offline.html`);
});

    // Check for updates automatically on startup
    checkForUpdates();
});

function quitApp() {
    // 1. Close all active widgets
    activeWidgets.forEach(w => w.close());
    activeWidgets.clear();

    // 2. Kill the background server process
    if (serverProcess) {
        serverProcess.kill();
    }

    // 3. Quit the application
    app.quit(); 
}

// Graceful shutdown to clean up background tasks
app.on('will-quit', (event) => {
    if (serverProcess) {
        serverProcess.kill();
    }
});
