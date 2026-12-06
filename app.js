
/* =====================================================
   SMARTPOS
   A Nexora Digital Product
   PART 1: CORE, SUPABASE AND AUTHENTICATION
===================================================== */

"use strict";

/* ---------- SUPABASE CONFIGURATION ---------- */

const SUPABASE_URL =
    "https://rllifzccztgddtxezlws.supabase.co";

// Keep the same sb_publishable_ key from your old app.js.
const SUPABASE_KEY = "sb_publishable_jjsgJSj00VRPGFRcr6xSjw_39RYcG4A";

const supabaseAvailable = !!window.supabase;

const db = supabaseAvailable
    ? window.supabase.createClient(
        SUPABASE_URL,
        SUPABASE_KEY
    )
    : {
        auth: {
            getSession: async () => ({
                data: { session: null },
                error: null
            }),

            signInWithPassword: async () => ({
                data: null,
                error: new Error("Internet connection required for online login.")
            }),

            signOut: async () => ({
                error: null
            })
        },

        rpc: async () => ({
            data: null,
            error: new Error("Supabase is unavailable offline.")
        }),

        from: () => {
            throw new Error("Supabase is unavailable offline.");
        }
    };

if (!supabaseAvailable) {
    console.warn(
        "SmartPOS started without Supabase. Offline mode is available."
    );
}



/* ---------- APPLICATION STATE ---------- */

let currentUser = null;
let profile = null;
let products = [];
let vatSettings = null;
let customers = [];
let cart = [];
let lastReceipt = null;

let currentBranch = null;
let currentRegister = null;
let isOfflineSession = false;
let offlineSyncInProgress = false;

/* ---------- SMARTPOS OFFLINE STORAGE ---------- */

const SMARTPOS_DB_NAME = "SmartPOS_Offline";
const SMARTPOS_DB_VERSION = 6;

let smartposOfflineDB = null;




function openSmartPOSOfflineDB() {
    return new Promise((resolve, reject) => {
        if (!window.indexedDB) {
            reject(new Error("Offline storage is not supported on this device."));
            return;
        }

        const request = indexedDB.open(
            SMARTPOS_DB_NAME,
            SMARTPOS_DB_VERSION
        );

        request.onupgradeneeded = function (event) {
            const database = event.target.result;

            // Store pending offline sales.
            if (!database.objectStoreNames.contains("offline_sales")) {
                const store = database.createObjectStore(
                    "offline_sales",
                    { keyPath: "device_transaction_id" }
                );

                store.createIndex("sync_status", "sync_status", {
                    unique: false
                });
            }

            // Store products for offline use.
            if (!database.objectStoreNames.contains("offline_products")) {
                database.createObjectStore(
                    "offline_products",
                    { keyPath: "id" }
                );
            }

            // Store employee profiles for offline access.
            if (!database.objectStoreNames.contains("offline_profiles")) {
                database.createObjectStore(
                    "offline_profiles",
                    { keyPath: "id" }
                );
            }

            // Store offline employee PIN credentials.
            if (!database.objectStoreNames.contains("offline_credentials")) {
                database.createObjectStore(
                    "offline_credentials",
                    { keyPath: "id" }
                );
            }
        };

        request.onsuccess = function () {
            smartposOfflineDB = request.result;

            smartposOfflineDB.onversionchange = function () {
                smartposOfflineDB.close();
                smartposOfflineDB = null;
            };

            resolve(smartposOfflineDB);
        };

        request.onerror = function () {
            reject(request.error);
        };
    });
}



/* ---------- OFFLINE SALE QUEUE ---------- */

async function saveOfflineSale(sale) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_sales",
            "readwrite"
        );

        transaction.objectStore("offline_sales").add(sale);

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

async function getOfflineSales() {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_sales",
            "readonly"
        );

        const request = transaction
            .objectStore("offline_sales")
            .getAll();

        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
    });
}

async function updateOfflineSale(transactionId, updates) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_sales",
            "readwrite"
        );

        const store = transaction.objectStore("offline_sales");
        const request = store.get(transactionId);

        request.onsuccess = () => {
            if (!request.result) {
                reject(new Error("Offline sale was not found."));
                return;
            }

            store.put({
                ...request.result,
                ...updates
            });
        };

        request.onerror = () => reject(request.error);
        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}



async function ensureSmartPOSDevice() {
    if (!profile) {
        throw new Error("User profile is unavailable.");
    }

    const prefix =
        `smartpos_device_${profile.store_id}_${profile.branch_id}_`;

    // First look for credentials already saved on this terminal.
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);

        if (key && key.startsWith(prefix)) {
            const savedCredentials = localStorage.getItem(key);

            if (savedCredentials) {
                const credentials = JSON.parse(savedCredentials);

                if (
                    credentials.device_id &&
                    credentials.device_token &&
                    credentials.register_id
                ) {
                    return credentials;
                }
            }
        }
    }

    // No saved credentials. Registration requires internet.
    if (!navigator.onLine) {
        throw new Error(
            "This terminal has not been initialized. Connect to the internet and ask an administrator to initialize it."
        );
    }

    const { data: registerId, error: registerError } =
        await db.rpc("smartpos_get_my_register");

    if (registerError) throw registerError;

    if (!registerId) {
        throw new Error("No active register was found.");
    }

    const storageKey = prefix + registerId;

    if (profile.role !== "admin") {
        throw new Error(
            "An administrator must initialize this terminal first."
        );
    }

    const { data, error } = await db.rpc(
        "smartpos_register_device",
        {
            p_register_id: registerId,
            p_device_name: "SmartPOS Web Terminal",
            p_device_type: "web"
        }
    );

    if (error) throw error;

    if (
        !data ||
        !data.success ||
        !data.device_id ||
        !data.device_token
    ) {
        throw new Error("Device registration failed.");
    }

    const credentials = {
        device_id: data.device_id,
        device_token: data.device_token,
        register_id: registerId
    };

    localStorage.setItem(
        storageKey,
        JSON.stringify(credentials)
    );

    return credentials;
}

/* ---------- GENERAL HELPERS ---------- */

function $(id) {
    return document.getElementById(id);
}

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, character => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;"
    })[character]);
}

function money(value) {
    return "K" + Number(value || 0).toFixed(2);
}

function message(text, isError = false) {
    const area = $("appMessage");

    if (area) {
        area.textContent = text;
        area.style.color = isError ? "#dc2626" : "#15803d";
        area.style.display = "block";
    } else {
        alert(text);
    }
}

function clearMessage() {
    const area = $("appMessage");

    if (area) {
        area.textContent = "";
        area.style.display = "none";
    }
}

function setLoading(button, loading, originalText = "Please wait...") {
    if (!button) return;

    if (loading) {
        button.dataset.originalText = button.textContent;
        button.disabled = true;
        button.textContent = originalText;
    } else {
        button.disabled = false;
        button.textContent =
            button.dataset.originalText || originalText;
    }
}

/* ---------- AUTHENTICATION ---------- */

async function login(event) {
    if (event) event.preventDefault();

    clearMessage();

    const email = $("email")?.value.trim();
    const password = $("password")?.value;

    if (!email || !password) {
        return message("Enter your email and password.", true);
    }

    const button = $("loginForm")?.querySelector(
        'button[type="submit"]'
    );

    setLoading(button, true, "Signing in...");

    try {
        const { data, error } = await db.auth.signInWithPassword({
            email,
            password
        });

        if (error) throw error;

        
currentUser = data.user;
isOfflineSession = false;

// Check whether this account already has a business profile.
const { data: existingProfile, error: profileCheckError } = await db
    .from("profiles")
    .select("id")
    .eq("id", currentUser.id)
    .maybeSingle();

if (profileCheckError) {
    throw profileCheckError;
}

// New business owners have registration details in their metadata.
if (!existingProfile) {
    const registration =
        currentUser.user_metadata?.smartpos_registration;

    if (!registration) {
        throw new Error(
            "No SmartPOS business profile found. Please contact your administrator."
        );
    }

    const { data: registrationResult, error: registrationError } =
        await db.rpc("smartpos_register_new_business", {
            p_store_name: registration.store_name,
            p_username: registration.username,
            p_full_name: registration.full_name,
            p_business_type: registration.business_type,
            p_currency: registration.currency,
            p_phone: registration.phone || null
        });

    if (registrationError) {
        throw registrationError;
    }

    if (!registrationResult?.success) {
        throw new Error("Business registration could not be completed.");
    }

    console.log(
        "New SmartPOS business registered:",
        registrationResult
    );
}

// Load the newly created or existing profile.
await loadProfile();


        if (!profile || profile.active === false) {
            await db.auth.signOut();
            currentUser = null;
            profile = null;

            throw new Error(
                "Your account is inactive or your profile could not be loaded."
            );
        }
       localStorage.removeItem("smartpos_local_logout");

        const loginScreen = $("loginScreen");
        const dashboard = $("dashboard");

        if (loginScreen) loginScreen.style.display = "none";
        if (dashboard) dashboard.style.display = "block";

        message("Welcome to SmartPOS.");

        await loadProducts();
        await loadCheckoutCustomers();

// Upload any pending offline sales after session restoration.
if (navigator.onLine) {
    await syncOfflineSales();
}

if (typeof showPage === "function") {
    showPage("pos");
}

    } catch (error) {
        console.error("Login error:", error);
        message(error.message || "Login failed.", true);

    } finally {
        setLoading(button, false);
    }
}

/* ---------- USER PROFILE ---------- */

/*
  This profile lookup assumes the existing table is named
  "profiles" and its user ID column is "id".

  If your original loadProfile() uses another table or
  column, we must retain that original query.
*/

async function loadProfile() {
    if (!currentUser) {
        throw new Error("No authenticated user found.");
    }

    if (navigator.onLine) {
        try {
            const { data, error } = await db
                .from("profiles")
                .select("*")
                .eq("id", currentUser.id)
                .single();

            if (error) throw error;

            if (!data || data.active === false) {
                throw new Error("User profile is missing or inactive.");
            }

            profile = data;

            // Save the latest authorized profile locally.
            await saveOfflineProfile(profile);

            return profile;

        } catch (error) {
    console.error("PROFILE ERROR NAME:", error.name);
    console.error("PROFILE ERROR MESSAGE:", error.message);
    console.error("PROFILE ERROR:", error);

    if (navigator.onLine) {
        throw error;
    }
        } }

    // Use a previously saved profile when genuinely offline.
    const savedProfile = await getOfflineProfile(currentUser.id);

    if (!savedProfile) {
        throw new Error(
            "No saved employee profile is available. Connect to the internet and log in first."
        );
    }

    if (
        savedProfile.id !== currentUser.id ||
        savedProfile.active !== true
    ) {
        throw new Error("Saved employee profile is invalid or inactive.");
    }

    profile = savedProfile;

    console.log("Employee profile restored from offline storage.");

    return profile;
}



/* ---------- SESSION RESTORATION ---------- */

async function restoreSession() {
    try {
                // Respect a previous local logout.
        if (localStorage.getItem("smartpos_local_logout") === "true") {
            showLoginScreen();
            return;
        }
        const { data, error } = await db.auth.getSession();

        if (error) throw error;

        const session = data.session;

        if (!session) {
            showLoginScreen();
            return;
        }

        currentUser = session.user;
        isOfflineSession = false;
        
        await loadProfile();
        // Restore this employee's saved theme.
      const savedTheme =
       localStorage.getItem(getThemeStorageKey()) || "main";

       selectTheme(savedTheme);
        if (!profile || profile.active === false) {
            await db.auth.signOut();
            currentUser = null;
            profile = null;
            showLoginScreen();
            return;
        }
        // Initialize this terminal when online.
// Existing saved credentials can also be used offline.
try {
    const device = await ensureSmartPOSDevice();

    console.log(
        "SmartPOS device ready:",
        device.device_id
    );

} catch (error) {
    console.error(
        "Device initialization error:",
        error.message
    );

    if (navigator.onLine) {
        message(
            "Device registration failed: " + error.message,
            true
        );
    }
}


    

        const loginScreen = $("loginScreen");
        const dashboard = $("dashboard");

        if (loginScreen) loginScreen.style.display = "none";
        if (dashboard) dashboard.style.display = "block";

await loadProducts();

// Automatically upload pending offline sales
// after the employee's online session is restored.
if (navigator.onLine && !isOfflineSession) {
    await syncOfflineSales();
}

if (typeof showPage === "function") {
    showPage("sales");
}
    } catch (error) {
        console.error("Session restoration error:", error);

        showLoginScreen();
        message("Could not restore your session. Please sign in again.", true);
    }
}

function showLoginScreen() {
    const loginScreen = $("loginScreen");
    const dashboard = $("dashboard");

    if (loginScreen) loginScreen.style.display = "block";
    if (dashboard) dashboard.style.display = "none";
}

/* ---------- LOGOUT ---------- */



async function logout() {
    const confirmed = confirm("Are you sure you want to log out?");

    if (!confirmed) return;

    // Prevent automatic session restoration after logout.
    try {
        localStorage.setItem("smartpos_local_logout", "true");
    } catch (error) {
        console.error("Could not save logout lock:", error);
    }

    // Sign out from Supabase only for an online session.
    if (!isOfflineSession && navigator.onLine) {
        try {
            const { error } = await db.auth.signOut();

            if (error) {
                console.error("Online logout error:", error);
            }
        } catch (error) {
            console.error("Logout connection error:", error);
        }
    }

    // Clear application session.
    currentUser = null;
    profile = null;
    products = [];
    cart = [];
    lastReceipt = null;
    currentBranch = null;
    currentRegister = null;
    isOfflineSession = false;

    // Clear sensitive information from the interface.
    const receiptArea = $("receiptArea");

    if (receiptArea) {
        receiptArea.innerHTML = "";
        receiptArea.style.display = "none";
    }

    if ($("offlinePin")) $("offlinePin").value = "";
    if ($("newOfflinePin")) $("newOfflinePin").value = "";
    if ($("confirmOfflinePin")) $("confirmOfflinePin").value = "";

    showLoginScreen();
    clearMessage();

    if ($("loginForm")) {
        $("loginForm").reset();
    }

    message("You have been logged out.");
}

/* ---------- AUTH STATE LISTENER ---------- */

/* ---------- AUTH STATE LISTENER ---------- */

if (
    db &&
    db.auth &&
    typeof db.auth.onAuthStateChange === "function"
) {
    db.auth.onAuthStateChange((event, session) => {
        if (event === "SIGNED_OUT") {
            currentUser = null;
            profile = null;
        }

        if (session?.user) {
            currentUser = session.user;
            isOfflineSession = false;
        }
    });
} else {
    console.warn(
        "Supabase authentication listener unavailable. Offline startup will continue."
    );
}
    

/* ---------- APPLICATION STARTUP ---------- */

async function registerBusiness(event) {
    if (event) event.preventDefault();

    const form = $("businessRegistrationForm");
    const button = $("registerBusinessButton");
    const status = $("registrationMessage");

    const storeName = $("regStoreName")?.value.trim();
    const businessType = $("regBusinessType")?.value;
    const fullName = $("regFullName")?.value.trim();
    const username = $("regUsername")?.value.trim();
    const phone = $("regPhone")?.value.trim();
    const email = $("regEmail")?.value.trim();
    const password = $("regPassword")?.value;
    const currency = $("regCurrency")?.value;

    if (!storeName || !fullName || !username || !email || !password) {
        status.textContent = "Please complete all required fields.";
        return;
    }

    if (!navigator.onLine || !supabaseAvailable) {
        status.textContent = "Internet connection is required to register.";
        return;
    }

    setLoading(button, true, "Creating account...");

    try {
        const { data, error } = await db.auth.signUp({
            email,
            password,
            options: {
                data: {
                    smartpos_registration: {
                        store_name: storeName,
                        business_type: businessType,
                        full_name: fullName,
                        username,
                        phone,
                        currency
                    }
                }
            }
        });

        if (error) throw error;

        status.textContent =
            "Account created! Check your email and confirm your address. Then return to SmartPOS and sign in to finish business registration and activate your 7-day free trial.";

        form.reset();

    } catch (error) {
        console.error("Business registration error:", error);

        status.textContent =
            error.message || "Registration failed. Please try again.";

    } finally {
        setLoading(button, false);
    }
}


async function startSmartPOS() {
    console.log("SmartPOS by Nexora Digital is starting...");

    const loginForm = $("loginForm");

    if (loginForm) {
        loginForm.onsubmit = login;
    }
    const saveVatButton = $("saveVatSettingsButton");

    if (saveVatButton) {
        saveVatButton.onclick = saveVatSettings;
}
    const registrationForm = $("businessRegistrationForm");

    if (registrationForm) {
         registrationForm.onsubmit = registerBusiness;
}

const showRegistrationButton = $("showRegistrationButton");

if (showRegistrationButton) {
    showRegistrationButton.onclick = () => {
        $("loginForm").style.display = "none";
        showRegistrationButton.style.display = "none";
        $("businessRegistrationForm").style.display = "block";
        $("registrationMessage").textContent = "";
    };
}

const backToLoginButton = $("backToLoginButton");

if (backToLoginButton) {
    backToLoginButton.onclick = () => {
        $("businessRegistrationForm").style.display = "none";
        $("loginForm").style.display = "block";
        $("showRegistrationButton").style.display = "block";
        $("registrationMessage").textContent = "";
    };
}
    initialiseNavigation();

    const paymentMethod = $("checkoutPaymentMethod");

    if (paymentMethod) {
        paymentMethod.onchange = updateCheckoutPaymentFields;
        updateCheckoutPaymentFields();
    }

    checkConnection();

    const status = $("connectionStatus");

    try {
        await openSmartPOSOfflineDB();

        console.log("SmartPOS offline storage is ready.");

        if (status) {
            status.textContent = "SmartPOS ready";
        }
    } catch (error) {
        console.error("Offline storage error:", error);

        if (status) {
            status.textContent = "Offline storage unavailable";
        }
    }

    await restoreSession();
}

if (document.readyState === "loading") {
    document.addEventListener(
        "DOMContentLoaded",
        startSmartPOS
    );
} else {
    startSmartPOS();
}

/* ========== END OF PART 1 ========== */

/* =====================================================
   PART 2: PRODUCTS, INVENTORY, CART AND CASH CHECKOUT
===================================================== */

/* ---------- PRODUCT LOADING ---------- */



async function loadProducts() {
    try {
        await loadVatSettings();

        if (navigator.onLine && !isOfflineSession) {
            const { data, error } = await db.rpc(
                "smartpos_get_products_for_vat"
            );

            if (error) throw error;

            products = Array.isArray(data) ? data : [];

            try {
                await saveOfflineProducts(products);
                console.log("Offline VAT-enabled products updated.");
            } catch (storageError) {
                console.error(
                    "Could not save offline products:",
                    storageError
                );
            }

        } else {
            products = await getOfflineProducts();

            if (!products.length) {
                throw new Error(
                    "No saved products found. Connect to the internet first to download products."
                );
            }

            message("Offline mode: using saved products.");
        }

        renderProducts();
        populateStockProducts();

        if (navigator.onLine && !isOfflineSession) {
            await loadInactiveProducts();
        }

    } catch (error) {
        console.error("Product loading error:", error);
        message("Could not load products: " + error.message, true);
    }
}

async function loadCheckoutCustomers() {
    const select = $("checkoutCustomer");

    if (!select) return;

    // Keep Walk-in Customer as the default.
    select.innerHTML = '<option value="">Walk-in Customer</option>';

    if (!navigator.onLine || isOfflineSession) {
        console.log("Customer list requires an online session.");
        return;
    }

    try {
        const { data, error } = await db
            .from("customers")
            .select("id, full_name, phone")
            .eq("active", true)
            .order("full_name");

        if (error) throw error;

        (data || []).forEach(customer => {
            const option = document.createElement("option");

            option.value = customer.id;
            option.textContent = customer.phone
                ? `${customer.full_name} (${customer.phone})`
                : customer.full_name;

            select.appendChild(option);
        });

        console.log(
            "Checkout customers loaded:",
            (data || []).length
        );

    } catch (error) {
        console.error("Customer loading error:", error);
        message("Could not load customers: " + error.message, true);
    }
}

async function createCustomer() {
    const status = $("customerMessage");

    const fullName = $("newCustomerName")?.value.trim();
    const phone = $("newCustomerPhone")?.value.trim() || null;
    const email = $("newCustomerEmail")?.value.trim() || null;
    const businessName = $("newCustomerBusiness")?.value.trim() || null;
    const address = $("newCustomerAddress")?.value.trim() || null;
    const tpin = $("newCustomerTpin")?.value.trim() || "";

    if (!fullName) {
        status.textContent = "Enter the customer's full name.";
        return;
    }

    if (tpin && !/^[0-9]{10}$/.test(tpin)) {
        status.textContent = "TPIN must contain exactly 10 digits.";
        return;
    }

    if (!navigator.onLine || isOfflineSession) {
        status.textContent =
            "Connect to the internet to register a customer.";
        return;
    }

    if (!profile || !profile.store_id) {
        status.textContent = "Your business profile is unavailable.";
        return;
    }

    try {
        status.textContent = "Saving customer...";

        const { data, error } = await db
            .from("customers")
            .insert({
                store_id: profile.store_id,
                full_name: fullName,
                phone,
                email,
                business_name: businessName,
                address
            })
            .select("id")
            .single();

        if (error) throw error;

        const customerId = data.id;

        if (tpin) {
            status.textContent = "Securing customer TPIN...";

            const { data: tpinResult, error: tpinError } =
                await db.rpc(
                    "smartpos_set_customer_tpin",
                    {
                        p_customer_id: customerId,
                        p_tpin: tpin
                    }
                );

            if (tpinError) {
                throw new Error(
                    "Customer was registered, but TPIN could not be saved: " +
                    tpinError.message
                );
            }

            if (!tpinResult?.success) {
                throw new Error(
                    "Customer was registered, but TPIN registration was unsuccessful."
                );
            }
        }

        $("newCustomerName").value = "";
        $("newCustomerPhone").value = "";
        $("newCustomerEmail").value = "";
        $("newCustomerBusiness").value = "";
        $("newCustomerTpin").value = "";
        $("newCustomerAddress").value = "";

        status.textContent = tpin
            ? "Customer registered and TPIN secured successfully."
            : "Customer registered successfully.";

        await loadCustomers();
        await loadCheckoutCustomers();

    } catch (error) {
        console.error("Customer registration error:", error);

        $("newCustomerTpin").value = "";

        status.textContent =
            error.message || "Could not register customer.";
    }
}




async function loadCustomers() {
    const list = $("customersList");

    if (!list) return;

    if (!navigator.onLine || isOfflineSession) {
        list.textContent =
            "Customer directory requires an internet connection.";
        return;
    }

    try {
        list.textContent = "Loading customers...";

        const { data, error } = await db
            .from("customers")
            .select("id, full_name, phone, email, business_name, active")
            .eq("active", true)
            .order("full_name");

        if (error) throw error;

        customers = Array.isArray(data) ? data : [];

        filterCustomers();

    } catch (error) {
        console.error("Customer loading error:", error);
        list.textContent =
            "Could not load customers: " + error.message;
    }
}


function filterCustomers() {
    const list = $("customersList");
    const search = $("customerSearch")?.value.trim().toLowerCase() || "";

    if (!list) return;

    list.replaceChildren();

    const filtered = customers.filter(customer =>
        (customer.full_name || "").toLowerCase().includes(search) ||
        (customer.phone || "").toLowerCase().includes(search)
    );

    if (!filtered.length) {
        list.textContent = customers.length
            ? "No matching customers found."
            : "No registered customers yet.";

        return;
    }

    filtered.forEach(customer => {
        const card = document.createElement("div");
        card.className = "card";

        const name = document.createElement("h3");
        name.textContent = customer.full_name;

        const phone = document.createElement("p");
        phone.textContent = "Phone: " + (customer.phone || "Not provided");

        const email = document.createElement("p");
        email.textContent = "Email: " + (customer.email || "Not provided");

        const business = document.createElement("p");
        business.textContent =
            "Business: " + (customer.business_name || "Not provided");

        const historyButton = document.createElement("button");

         historyButton.textContent = "View Purchase History";

         historyButton.onclick = () => {
         viewCustomerPurchaseHistory(customer.id, customer.full_name);
};

card.append(name, phone, email, business, historyButton);
        list.appendChild(card);
    });
}

async function viewCustomerPurchaseHistory(customerId, customerName) {
    let area = $("customerPurchaseHistory");

    if (!area) {
        area = document.createElement("div");
        area.id = "customerPurchaseHistory";
        area.className = "card";

        $("customersList").after(area);
    }

    area.replaceChildren();

    const heading = document.createElement("h2");
    heading.textContent = customerName + " - Purchase History";

    const status = document.createElement("p");
    status.textContent = "Loading purchase history...";

    area.append(heading, status);

    area.scrollIntoView({
        behavior: "smooth",
        block: "start"
    });

    try {
        if (!navigator.onLine || isOfflineSession) {
            throw new Error(
                "Connect to the internet to view purchase history."
            );
        }

        const { data, error } = await db.rpc(
            "smartpos_get_customer_purchase_history",
            {
                p_customer_id: customerId
            }
        );

        if (error) throw error;

        const purchases = Array.isArray(data) ? data : [];

        area.replaceChildren(heading);

        if (!purchases.length) {
            const empty = document.createElement("p");
            empty.textContent = "This customer has no recorded purchases yet.";
            area.appendChild(empty);
            return;
        }

        const sales = new Map();

        purchases.forEach(item => {
            if (!sales.has(item.sale_id)) {
                sales.set(item.sale_id, {
                    receipt: item.receipt_number,
                    date: item.sale_date,
                    total: Number(item.sale_total || 0),
                    payment: item.payment_method,
                    items: []
                });
            }

            sales.get(item.sale_id).items.push(item);
        });

        let lifetimeTotal = 0;

        sales.forEach(sale => {
            lifetimeTotal += sale.total;

            const card = document.createElement("div");
            card.className = "card";

            const receipt = document.createElement("h3");
            receipt.textContent = "Receipt: " + (sale.receipt || "-");

            const date = document.createElement("p");
            date.textContent =
                "Date: " + new Date(sale.date).toLocaleString();

            const payment = document.createElement("p");
            payment.textContent =
                "Payment Method: " + (sale.payment || "-");

            card.append(receipt, date, payment);

            const productHeading = document.createElement("h4");
            productHeading.textContent = "Products Purchased";
            card.appendChild(productHeading);

            sale.items.forEach(item => {
                const product = document.createElement("p");

                product.textContent =
                    item.product_name +
                    " | Qty: " + item.quantity +
                    " | Total: " + money(item.line_total);

                card.appendChild(product);
            });

            const total = document.createElement("h3");
            total.textContent = "Sale Total: " + money(sale.total);

            card.appendChild(total);
            area.appendChild(card);
        });

        const summary = document.createElement("div");
        summary.className = "card";

        const summaryHeading = document.createElement("h3");
        summaryHeading.textContent = "Customer Spending Summary";

        const count = document.createElement("p");
        count.textContent = "Total Purchases: " + sales.size;

        const spending = document.createElement("h2");
        spending.textContent =
            "Lifetime Spending: " + money(lifetimeTotal);

        summary.append(summaryHeading, count, spending);
        area.appendChild(summary);

        const closeButton = document.createElement("button");
        closeButton.textContent = "Close Purchase History";

        closeButton.onclick = () => {
            area.remove();
        };

        area.appendChild(closeButton);

    } catch (error) {
        console.error("Customer purchase history error:", error);
        status.textContent = error.message ||
            "Could not load purchase history.";
    }
}

async function saveOfflineProducts(productList) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_products",
            "readwrite"
        );

        const store = transaction.objectStore("offline_products");

        store.put({
            id: "latest",
            products: productList,
            saved_at: new Date().toISOString()
        });

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}


/* ---------- OFFLINE HISTORY AND REPORT CACHE ---------- */

async function saveOfflineSnapshot(cacheId, data) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_products",
            "readwrite"
        );

        transaction.objectStore("offline_products").put({
            id: cacheId,
            data: data,
            saved_at: new Date().toISOString()
        });

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

async function getOfflineSnapshot(cacheId) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_products",
            "readonly"
        );

        const request = transaction
            .objectStore("offline_products")
            .get(cacheId);

        request.onsuccess = () => {
            resolve(request.result?.data ?? null);
        };

        request.onerror = () => reject(request.error);
    });
}

async function loadVatSettings() {
    if (!profile || !profile.store_id) {
        throw new Error("Store profile is unavailable.");
    }

    const cacheId = `vat_settings_${profile.store_id}`;

    if (navigator.onLine && !isOfflineSession) {
        const { data, error } = await db.rpc(
            "smartpos_get_vat_settings"
        );

        if (error) throw error;

        const settings = Array.isArray(data)
            ? data[0]
            : data;

        if (!settings) {
            throw new Error("No VAT settings were returned.");
        }

        const rate = Number(settings.standard_vat_rate);

        if (
            !Number.isFinite(rate) ||
            rate < 0 ||
            !["exclusive", "inclusive"].includes(
                settings.vat_pricing_mode
            )
        ) {
            throw new Error("Invalid store VAT settings.");
        }

        vatSettings = {
            vat_registered: settings.vat_registered === true,
            standard_vat_rate: rate,
            vat_pricing_mode: settings.vat_pricing_mode
        };

        try {
            await saveOfflineSnapshot(cacheId, vatSettings);
        } catch (storageError) {
            console.error(
                "Could not cache VAT settings:",
                storageError
            );
        }

    } else {
        vatSettings = await getOfflineSnapshot(cacheId);

        if (!vatSettings) {
            throw new Error(
                "VAT settings have not been downloaded for offline use. Connect to the internet first."
            );
        }
    }

       if ($("vatRegistered")) {
           $("vatRegistered").value =
               String(vatSettings.vat_registered);
    }

       if ($("vatPricingMode")) {
           $("vatPricingMode").value =
                vatSettings.vat_pricing_mode;
    }

      if ($("standardVatRate")) {
          $("standardVatRate").value =
             vatSettings.standard_vat_rate;
    }
  
    console.log("SmartPOS VAT settings loaded:", vatSettings);

    return vatSettings;
}

async function saveVatSettings() {
    const messageArea = $("vatSettingsMessage");
    const button = $("saveVatSettingsButton");

    try {
        if (!navigator.onLine || isOfflineSession) {
            throw new Error("Connect to the internet to change VAT settings.");
        }

        const registered =
            $("vatRegistered").value === "true";

        const rate = Number($("standardVatRate").value);
        const mode = $("vatPricingMode").value;

        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
            throw new Error("VAT rate must be between 0 and 100.");
        }

        if (!["inclusive", "exclusive"].includes(mode)) {
            throw new Error("Invalid pricing mode.");
        }

        button.disabled = true;
        messageArea.textContent = "Saving VAT settings...";

        const { data, error } = await db.rpc(
            "smartpos_update_vat_settings",
            {
                p_vat_registered: registered,
                p_standard_vat_rate: rate,
                p_vat_pricing_mode: mode
            }
        );

        if (error) throw error;

        await loadVatSettings();

        if (typeof renderCart === "function") {
            cart = [];
            renderCart();
        }

        messageArea.textContent = "VAT settings saved successfully.";

    } catch (error) {
        console.error("VAT settings error:", error);
        messageArea.textContent = error.message;
    } finally {
        button.disabled = false;
    }
}

async function saveOfflineProfile(profileData) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_profiles",
            "readwrite"
        );

        transaction.objectStore("offline_profiles").put({
            id: profileData.id,
            profile: profileData,
            saved_at: new Date().toISOString()
        });

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
    });
}

async function hashOfflinePIN(pin, salt) {
    if (!window.crypto || !window.crypto.subtle) {
        throw new Error(
            "Secure PIN storage is unavailable. Open SmartPOS using HTTPS."
        );
    }

    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(pin),
        "PBKDF2",
        false,
        ["deriveBits"]
    );

    const hash = await crypto.subtle.deriveBits(
        {
            name: "PBKDF2",
            salt,
            iterations: 310000,
            hash: "SHA-256"
        },
        key,
        256
    );

    return Array.from(new Uint8Array(hash))
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
}


async function saveOfflinePIN(pin) {
    if (!profile || !profile.id) {
        throw new Error("Employee profile is unavailable.");
    }

    if (!/^[0-9]{6}$/.test(pin)) {
        throw new Error("Your PIN must contain exactly 6 digits.");
    }

    const salt = crypto.getRandomValues(
        new Uint8Array(16)
    );

    const pinHash = await hashOfflinePIN(pin, salt);

    const database =
        smartposOfflineDB || await openSmartPOSOfflineDB();

    const credential = {
        id: profile.id,
        email: currentUser.email.trim().toLowerCase(),
        salt: Array.from(salt),
        pin_hash: pinHash,
        iterations: 310000,
        created_at: new Date().toISOString(),
        expires_at: new Date(
            Date.now() + 7 * 24 * 60 * 60 * 1000
        ).toISOString(),
        failed_attempts: 0,
        locked_until: null
    };

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_credentials",
            "readwrite"
        );

        transaction.objectStore("offline_credentials").put(
            credential
        );

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

async function hashOfflinePIN(pin, salt) {
    if (!window.crypto || !window.crypto.subtle) {
        throw new Error(
            "Secure PIN storage is unavailable. Open SmartPOS using HTTPS."
        );
    }

    const encoder = new TextEncoder();

    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(pin),
        "PBKDF2",
        false,
        ["deriveBits"]
    );

    const hash = await crypto.subtle.deriveBits(
        {
            name: "PBKDF2",
            salt,
            iterations: 310000,
            hash: "SHA-256"
        },
        key,
        256
    );

    return Array.from(new Uint8Array(hash))
        .map(byte => byte.toString(16).padStart(2, "0"))
        .join("");
}


async function saveOfflinePIN(pin) {
    if (!profile || !profile.id) {
        throw new Error("Employee profile is unavailable.");
    }

    if (!/^[0-9]{6}$/.test(pin)) {
        throw new Error("Your PIN must contain exactly 6 digits.");
    }

    const salt = crypto.getRandomValues(
        new Uint8Array(16)
    );

    const pinHash = await hashOfflinePIN(pin, salt);

    const database =
        smartposOfflineDB || await openSmartPOSOfflineDB();

    const credential = {
        id: profile.id,
        email: currentUser.email.trim().toLowerCase(),
        salt: Array.from(salt),
        pin_hash: pinHash,
        iterations: 310000,
        created_at: new Date().toISOString(),
        expires_at: new Date(
            Date.now() + 7 * 24 * 60 * 60 * 1000
        ).toISOString(),
        failed_attempts: 0,
        locked_until: null
    };

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_credentials",
            "readwrite"
        );

        transaction.objectStore("offline_credentials").put(
            credential
        );

        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}


async function handleSaveOfflinePIN() {
    const pin = $("newOfflinePin")?.value || "";
    const confirmPin = $("confirmOfflinePin")?.value || "";

    const button = $("saveOfflinePinButton");

    if (isOfflineSession || !navigator.onLine) {
        return message(
            "You must be signed in online to set up an offline PIN.",
            true
        );
    }

    if (!/^[0-9]{6}$/.test(pin)) {
        return message("Your PIN must contain exactly 6 digits.", true);
    }

    if (pin !== confirmPin) {
        return message("The two PIN entries do not match.", true);
    }

    setLoading(button, true, "Saving PIN...");

    try {
        const { data, error } = await db.auth.getUser();

        if (error) throw error;

        if (!data.user || data.user.id !== currentUser?.id) {
            throw new Error(
                "Your online login could not be verified. Please sign in again."
            );
        }

        await loadProfile();

        if (!profile || profile.active !== true) {
            throw new Error("Your employee profile is inactive.");
        }

        await saveOfflinePIN(pin);

        $("newOfflinePin").value = "";
        $("confirmOfflinePin").value = "";

        message("Your offline PIN has been saved successfully.");

    } catch (error) {
        console.error("Offline PIN setup error:", error);
        message(error.message || "Could not save offline PIN.", true);

    } finally {
        setLoading(button, false);
    }
}

async function getOfflineProfile(userId) {
    const database = smartposOfflineDB || await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_profiles",
            "readonly"
        );

        const request = transaction
            .objectStore("offline_profiles")
            .get(userId);

        request.onsuccess = () => {
            resolve(request.result?.profile || null);
        };

        request.onerror = () => reject(request.error);
    });
}

async function verifyOfflinePIN(email, pin) {
    console.log("VERIFY 1: PIN VERIFICATION STARTED");
    email = String(email || "").trim().toLowerCase();

    if (!email || !/^[0-9]{6}$/.test(pin)) {
        throw new Error("Enter your email and six-digit PIN.");
    }

    const database =
        smartposOfflineDB || await openSmartPOSOfflineDB();
    console.log("VERIFY 2: DATABASE READY");

    const credential = await new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_credentials",
            "readonly"
        );

        const request = transaction
            .objectStore("offline_credentials")
            .getAll();

        request.onsuccess = () => {
            const match = (request.result || []).find(
                item => item.email === email
            );

            resolve(match || null);
        };

        request.onerror = () => reject(request.error);
    });

    if (!credential) {
        throw new Error(
            "No offline PIN is registered for this email. Connect to the internet first."
        );
    }
    console.log("CHECK 1: PIN CREDENTIAL FOUND");
    const now = Date.now();

    if (credential.expires_at &&
        now > new Date(credential.expires_at).getTime()) {
        throw new Error(
            "Your offline PIN has expired. Connect to the internet and sign in again."
        );
    }

    if (credential.locked_until &&
        now < new Date(credential.locked_until).getTime()) {
        throw new Error(
            "Too many incorrect PIN attempts. Please wait 15 minutes."
        );
    }

    if (credential.locked_until &&
        now >= new Date(credential.locked_until).getTime()) {
        credential.failed_attempts = 0;
        credential.locked_until = null;
    }

    const salt = new Uint8Array(credential.salt);

    const enteredHash = await hashOfflinePIN(pin, salt);
    console.log("CHECK 2: PIN HASH GENERATED");

    if (enteredHash !== credential.pin_hash) {
        credential.failed_attempts =
            Number(credential.failed_attempts || 0) + 1;

        if (credential.failed_attempts >= 5) {
            credential.locked_until = new Date(
                now + 15 * 60 * 1000
            ).toISOString();
        }

        await new Promise((resolve, reject) => {
            const transaction = database.transaction(
                "offline_credentials",
                "readwrite"
            );

            transaction.objectStore("offline_credentials").put(
                credential
            );

            transaction.oncomplete = resolve;
            transaction.onerror = () => reject(transaction.error);
        });

        throw new Error(
            credential.failed_attempts >= 5
                ? "Too many incorrect PIN attempts. Try again in 15 minutes."
                : "Incorrect offline PIN."
        );
    }

    const savedProfile = await getOfflineProfile(credential.id);
    console.log("CHECK 3: EMPLOYEE PROFILE LOADED", savedProfile);
  
    if (!savedProfile || savedProfile.active !== true) {
        throw new Error(
            "No valid active employee profile is saved on this device."
        );
    }

    credential.failed_attempts = 0;
    credential.locked_until = null;

    await new Promise((resolve, reject) => {
        const transaction = database.transaction(
            "offline_credentials",
            "readwrite"
        );

        transaction.objectStore("offline_credentials").put(
            credential
        );

        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error);
    });

    return savedProfile;
}


async function getOfflineProducts() {
    console.log("OFFLINE PRODUCTS: Opening database");

    const db = await openSmartPOSOfflineDB();

    return new Promise((resolve, reject) => {
        try {
            const transaction = db.transaction(
                ["offline_products"],
                "readonly"
            );

            const store = transaction.objectStore("offline_products");
            const request = store.get("latest");

            request.onsuccess = function () {
                const savedData = request.result;

                const savedProducts = Array.isArray(savedData?.products)
                    ? savedData.products
                    : [];

                console.log(
                    "OFFLINE PRODUCTS: Loaded",
                    savedProducts.length
                );

                resolve(savedProducts);
            };

            request.onerror = function () {
                reject(request.error || new Error(
                    "Could not read saved offline products."
                ));
            };

            transaction.onerror = function () {
                reject(transaction.error || new Error(
                    "Offline products transaction failed."
                ));
            };

        } catch (error) {
            reject(error);
        }
    });
}


async function loginOffline() {
    console.log("OFFLINE LOGIN: STARTED");

    const emailField = $("email");
    const pinField = $("offlinePin");
    const button = $("offlineLoginButton");

    const email = emailField?.value?.trim() || "";
    const pin = pinField?.value || "";

    alert(
    "EMAIL FIELD FOUND: " + !!emailField +
    "\nEMAIL ENTERED: " + !!email +
    "\nPIN FIELD FOUND: " + !!pinField +
    "\nPIN ENTERED: " + !!pin +
    "\nPIN LENGTH: " + pin.length
);

    if (!email || !pin) {
        message("Enter your email and offline PIN.", true);
        console.error("OFFLINE LOGIN STOPPED: Missing email or PIN.");
        return;
    }

    try {
        setLoading(button, true, "Checking PIN...");

        console.log("OFFLINE LOGIN: Starting PIN verification");

        const savedProfile = await verifyOfflinePIN(email, pin);

        console.log("OFFLINE LOGIN: PIN VERIFIED", !!savedProfile);

        if (!savedProfile) {
            throw new Error("Offline profile could not be verified.");
        }

        localStorage.setItem("smartpos_local_logout", "true");

        currentUser = {
            id: savedProfile.id,
            email: email.toLowerCase()
        };

        profile = savedProfile;
        isOfflineSession = true;

        console.log("OFFLINE LOGIN: Loading saved products");

        const savedProducts = await getOfflineProducts();

        products = Array.isArray(savedProducts)
            ? savedProducts
            : [];

        if (!products.length) {
            throw new Error(
                "No saved products found. Connect online and load products first."
            );
        }

        cart = [];
        lastReceipt = null;

        const loginScreen = $("loginScreen");
        const dashboard = $("dashboard");

        if (loginScreen) {
            loginScreen.style.display = "none";
        }

        if (dashboard) {
            dashboard.style.display = "block";
        }

        if (pinField) {
            pinField.value = "";
        }

        renderProducts();
        populateStockProducts();

        message("Offline login successful. Using saved SmartPOS data.");

        if (typeof showPage === "function") {
            showPage("pos");
        }

        console.log("OFFLINE LOGIN: DASHBOARD OPENED");

    } catch (error) {
        console.error("OFFLINE LOGIN FAILED:", error);
        message(error.message || "Offline login failed.", true);

    } finally {
        setLoading(button, false);
    }
}

/* ---------- PRODUCT DISPLAY ---------- */


function renderProducts() {
    const activeProducts = products.filter(
        product => product.active !== false
    );

    ["productList", "productListSale"].forEach(id => {
        const area = $(id);
        if (!area) return;

        area.innerHTML = "";

        if (!activeProducts.length) {
            area.innerHTML = "<p>No products found.</p>";
            return;
        }

        activeProducts.forEach(product => {
            const card = document.createElement("div");
            card.className = "card";

            card.innerHTML = `
                <h3>${escapeHTML(product.product_name)}</h3>
                <p>SKU: ${escapeHTML(product.sku || "-")}</p>
                <p>Price: ${money(product.selling_price)}</p>
                <p>Stock: ${Number(product.quantity || 0)}</p>
                <p>Tax Category: ${escapeHTML(product.tax_category || "standard")}</p>

              <button type="button"
                  onclick="editProduct('${product.id}')">
                  Edit Product
              </button>
              <button type="button"
                   onclick="toggleProductStatus('${product.id}', false)">
                   Deactivate Product
              </button>
              <button type="button"
                    ${Number(product.quantity) <= 0 ? "disabled" : ""}
                    onclick="addToCart('${product.id}')">
                    Add to Cart
              </button>
            `;

            area.appendChild(card);
        });
    });

    const inventory = $("inventoryList");

    if (inventory) {
        inventory.innerHTML = activeProducts.map(product => `
            <div class="card">
                <strong>${escapeHTML(product.product_name)}</strong>
                <p>SKU: ${escapeHTML(product.sku || "-")}</p>
                <p>Current quantity: ${Number(product.quantity || 0)}</p>
            </div>
        `).join("");
    }
}

function editProduct(productId) {
    const product = products.find(
        item => String(item.id) === String(productId)
    );

    if (!product) {
        return message("Product not found.", true);
    }

    $("editProductId").value = product.id;
    $("editProductName").value = product.product_name || "";
    $("editProductSku").value = product.sku || "";
    $("editProductPrice").value = product.selling_price;
    $("editProductTaxCategory").value =
        product.tax_category || "standard";

    $("editProductMessage").textContent = "";
    $("editProductArea").style.display = "block";

    $("editProductArea").scrollIntoView({
        behavior: "smooth",
        block: "start"
    });
}

function cancelProductEdit() {
    $("editProductArea").style.display = "none";
    $("editProductId").value = "";
}

async function saveProductChanges() {
    const id = $("editProductId").value;
    const name = $("editProductName").value.trim();
    const sku = $("editProductSku").value.trim();
    const price = Number($("editProductPrice").value);
    const taxCategory = $("editProductTaxCategory").value;

    const messageArea = $("editProductMessage");

    if (
        !id ||
        !name ||
        !sku ||
        !Number.isFinite(price) ||
        price < 0 ||
        !["standard", "zero_rated", "exempt"].includes(taxCategory)
    ) {
        messageArea.textContent = "Please enter valid product details.";
        return;
    }

    try {
        const { error } = await db.rpc(
            "smartpos_update_product",
            {
                p_product_id: id,
                p_name: name,
                p_sku: sku,
                p_price: price,
                p_tax_category: taxCategory
            }
        );

        if (error) throw error;

        messageArea.textContent = "Product updated successfully.";

        await loadProducts();

        cancelProductEdit();

        message("Product updated successfully.");

    } catch (error) {
        console.error("Product update error:", error);
        messageArea.textContent = error.message;
    }
}

async function toggleProductStatus(productId, active) {
    const action = active ? "reactivate" : "deactivate";

    if (!confirm(`Are you sure you want to ${action} this product?`)) {
        return;
    }

    try {
        const { error } = await db.rpc(
            "smartpos_set_product_status",
            {
                p_product_id: productId,
                p_active: active
            }
        );

        if (error) throw error;

        await loadProducts();

        message(
            active
                ? "Product reactivated successfully."
                : "Product deactivated successfully."
        );

    } catch (error) {
        console.error("Product status update error:", error);
        message(error.message, true);
    }
}

/* ---------- STOCK PRODUCT SELECTOR ---------- */

function populateStockProducts() {
    const select = $("stockProduct");
    if (!select) return;

    select.innerHTML = `
        <option value="">Select product</option>
    `;

    products
        .filter(product => product.active !== false)
        .forEach(product => {
            const option = document.createElement("option");

            option.value = product.id;
            option.textContent = product.product_name;

            select.appendChild(option);
        });
}

/* ---------- CREATE PRODUCT ---------- */

async function createProduct(event) {
    if (event) event.preventDefault();

    const name = $("productName")?.value.trim();
    const sku = $("productSku")?.value.trim();
    const price = Number($("productPrice")?.value);
    const taxCategory = $("productTaxCategory")?.value;

    if (
        !name ||
        !sku ||
        !Number.isFinite(price) ||
        price <= 0 ||
        !["standard", "zero_rated", "exempt"].includes(taxCategory)
    ) {
        return message("Enter valid product details.", true);
    }

    try {
        const { error } = await db.rpc(
            "smartpos_create_product",
            {
                p_name: name,
                p_sku: sku,
                p_price: price,
                p_tax_category: taxCategory
            }
        );

        if (error) throw error;

        $("productForm")?.reset();

        message("Product created successfully.");
        await loadProducts();

    } catch (error) {
        message(error.message, true);
    }
}

/* ---------- RECEIVE STOCK ---------- */

async function receiveStock(event) {
    if (event) event.preventDefault();

    const productId = $("stockProduct")?.value;
    const quantity = Number($("stockQuantity")?.value);

    if (!productId || !Number.isFinite(quantity) || quantity <= 0) {
        return message("Select a product and enter a valid quantity.", true);
    }

    try {
        const { error } = await db.rpc(
            "smartpos_receive_stock",
            {
                p_product_id: productId,
                p_quantity: quantity
            }
        );

        if (error) throw error;

        $("stockForm")?.reset();

        message("Stock received successfully.");
        await loadProducts();

    } catch (error) {
        message(error.message, true);
    }
}

/* ---------- CART ---------- */

function addToCart(productId) {
    const product = products.find(
        item => String(item.id) === String(productId)
    );

    if (!product) {
        return message("Product not found.", true);
    }

    const stock = Number(
        product.stock_quantity ?? product.quantity ?? 0
    );

    const existing = cart.find(
        item => String(item.id) === String(productId)
    );

    if (existing) {
        if (existing.quantity + 1 > stock) {
            return message("Not enough stock available.", true);
        }

        existing.quantity++;
    } else {
        if (stock < 1) {
            return message("This product is out of stock.", true);
        }

        
cart.push({
    id: product.id,
    product_name: product.product_name || product.name,
    selling_price: Number(product.selling_price),
    tax_rate: Number(product.tax_rate || 0),
    tax_category: product.tax_category || "standard",
    quantity: 1,
    discount: 0
});

    }

    renderCart();
}
function changeQuantity(productId, amount) {
    const item = cart.find(
        product => String(product.id) === String(productId)
    );

    if (!item) return;

    const product = products.find(
        product => String(product.id) === String(productId)
    );

    if (!product) return;

    const stock = Number(
        product.stock_quantity ?? product.quantity ?? 0
    );

    const newQuantity = item.quantity + amount;

    if (newQuantity <= 0) {
        cart = cart.filter(
            product => String(product.id) !== String(productId)
        );
    } else if (newQuantity > stock) {
        return message("Not enough stock available.", true);
    } else {
        item.quantity = newQuantity;
    }

    renderCart();
}

/* ---------- CART TOTALS ---------- */


function calculateCartTotals() {
    let subtotal = 0;
    let discountTotal = 0;
    let taxTotal = 0;
    let total = 0;

    const registered = vatSettings?.vat_registered === true;
    const pricingMode = vatSettings?.vat_pricing_mode || "exclusive";
    const standardRate = Number(vatSettings?.standard_vat_rate || 0);

    cart.forEach(item => {
        const price = Number(item.selling_price);
        const quantity = Number(item.quantity);
        const discountPct = Number(item.discount || 0);

        const lineSubtotal = price * quantity;
        const discount = lineSubtotal * discountPct / 100;
        const discountedAmount = lineSubtotal - discount;

        const category = item.tax_category || "standard";

        let rate = 0;

        if (registered && category === "standard") {
            rate = Number(item.tax_rate || standardRate);
        }

        let lineTax = 0;
        let lineTotal = discountedAmount;

        if (rate > 0) {
            if (pricingMode === "inclusive") {
                lineTax =
                    discountedAmount * rate / (100 + rate);
            } else {
                lineTax =
                    discountedAmount * rate / 100;

                lineTotal += lineTax;
            }
        }

        subtotal += lineSubtotal;
        discountTotal += discount;
        taxTotal += lineTax;
        total += lineTotal;
    });

    return {
        subtotal: Number(subtotal.toFixed(2)),
        discount: Number(discountTotal.toFixed(2)),
        tax: Number(taxTotal.toFixed(2)),
        total: Number(total.toFixed(2))
    };
}

/* ---------- CART DISPLAY ---------- */


function renderCart() {
    const area = $("cartItems");
    if (!area) return;

    area.innerHTML = "";

    cart.forEach(item => {
        const price = Number(item.selling_price);
        const quantity = Number(item.quantity);
        const discountPct = Number(item.discount || 0);

        const subtotal = price * quantity;
        const discountAmount = subtotal * discountPct / 100;
        const discountedAmount = subtotal - discountAmount;

        const registered = vatSettings?.vat_registered === true;
        const pricingMode = vatSettings?.vat_pricing_mode || "exclusive";
        const standardRate = Number(vatSettings?.standard_vat_rate || 0);
        const category = item.tax_category || "standard";

        let rate = 0;

        if (registered && category === "standard") {
            rate = Number(item.tax_rate || standardRate);
        }

        let itemTax = 0;
        let finalTotal = discountedAmount;

        if (rate > 0) {
            if (pricingMode === "inclusive") {
                itemTax = discountedAmount * rate / (100 + rate);
            } else {
                itemTax = discountedAmount * rate / 100;
                finalTotal += itemTax;
            }
        }

        const row = document.createElement("div");
        row.className = "cart-row";

        row.innerHTML = `
            <strong>${escapeHTML(item.product_name)}</strong>

            <p>${money(price)} × ${quantity}</p>

            <button type="button"
                data-minus="${escapeHTML(item.id)}">−</button>

            <button type="button"
                data-plus="${escapeHTML(item.id)}">+</button>

            <label>Discount (%)</label>

            <input type="number"
                min="0"
                max="100"
                step="0.01"
                value="${discountPct}"
                data-discount="${escapeHTML(item.id)}">

            <p>Discount amount: ${money(discountAmount)}</p>

            ${registered && rate > 0
                ? `<p>VAT (${rate}%): ${money(itemTax)}${pricingMode === "inclusive" ? " (included)" : ""}</p>`
                : ""}

            <p>Item total: ${money(finalTotal)}</p>
        `;

        area.appendChild(row);
    });

    area.querySelectorAll("[data-minus]").forEach(button => {
        button.onclick = () =>
            changeQuantity(button.dataset.minus, -1);
    });

    area.querySelectorAll("[data-plus]").forEach(button => {
        button.onclick = () =>
            changeQuantity(button.dataset.plus, 1);
    });

    area.querySelectorAll("[data-discount]").forEach(input => {
        input.onchange = () => {
            const item = cart.find(
                product =>
                    String(product.id) === String(input.dataset.discount)
            );

            if (!item) return;

            const discount = Number(input.value);

            if (!Number.isFinite(discount) ||
                discount < 0 ||
                discount > 100) {
                message("Discount must be between 0% and 100%.", true);
                renderCart();
                return;
            }

            item.discount = discount;
            renderCart();
        };
    });

    const totals = calculateCartTotals();

    if ($("cartTotal")) {
        $("cartTotal").textContent = money(totals.total);
    }

    if ($("cartSubtotal")) {
        $("cartSubtotal").textContent = money(totals.subtotal);
    }

    if ($("cartDiscount")) {
        $("cartDiscount").textContent = money(totals.discount);
    }

    if ($("cartTax")) {
        $("cartTax").textContent = money(totals.tax);
    }
}



/* ---------- CHECKOUT PAYMENT FIELDS ---------- */

function updateCheckoutPaymentFields() {
    const method = $("checkoutPaymentMethod")?.value;

    const cashFields = $("cashPaymentFields");
    const electronicFields = $("electronicPaymentFields");
    const cashInput = $("cashReceived");
    const referenceInput = $("checkoutPaymentReference");

    const isCash = method === "cash";

    if (cashFields) {
        cashFields.style.display = isCash ? "block" : "none";
    }

    if (electronicFields) {
        electronicFields.style.display = isCash ? "none" : "block";
    }

    if (cashInput) {
        cashInput.required = isCash;
        if (!isCash) cashInput.value = "";
    }

    if (referenceInput) {
        referenceInput.required = !isCash;
        if (isCash) referenceInput.value = "";
    }
}

/* ---------- CASH SALE ---------- */

function buildReceiptItems() {
    const registered = vatSettings?.vat_registered === true;
    const pricingMode = vatSettings?.vat_pricing_mode || "exclusive";
    const standardRate = Number(vatSettings?.standard_vat_rate || 0);

    return cart.map(item => {
        const unitPrice = Number(item.selling_price);
        const quantity = Number(item.quantity);
        const subtotal = unitPrice * quantity;
        const discountPercent = Number(item.discount || 0);
        const discountAmount = subtotal * discountPercent / 100;
        const discountedAmount = subtotal - discountAmount;

        const category = item.tax_category || "standard";

        const rate = registered && category === "standard"
            ? Number(item.tax_rate || standardRate)
            : 0;

        let taxAmount = 0;
        let lineTotal = discountedAmount;

        if (rate > 0) {
            if (pricingMode === "inclusive") {
                taxAmount = discountedAmount * rate / (100 + rate);
            } else {
                taxAmount = discountedAmount * rate / 100;
                lineTotal += taxAmount;
            }
        }

        return {
            product_name: item.product_name,
            quantity,
            unit_price: unitPrice,
            subtotal,
            discount: discountAmount,
            discount_percent: discountPercent,
            tax_amount: taxAmount,
            line_total: lineTotal
        };
    });
}

async function completeOfflineCashSale(cash) {
    try {
        if (!profile || !profile.id) {
            throw new Error("Employee profile is unavailable.");
        }

        if (!cart.length) {
            throw new Error("Your cart is empty.");
        }

        // Retrieve this terminal's registered device credentials.
        const device = await ensureSmartPOSDevice();

        const saleItems = cart.map(item => ({
    product_id: item.id,
    quantity: Number(item.quantity),
    discount: Number(item.discount || 0),
    unit_price: Number(item.selling_price),
    tax_rate: Number(item.tax_rate || 0),
    tax_category: item.tax_category || "standard"
}));

        // Validate the information before saving.
        for (const item of saleItems) {
            if (
                !item.product_id ||
                !Number.isFinite(item.quantity) ||
                item.quantity <= 0 ||
                !Number.isFinite(item.unit_price) ||
                !Number.isFinite(item.tax_rate)
            ) {
                throw new Error("A cart item has invalid sale information.");
            }
        }
        const totals = calculateCartTotals();

        if (cash < totals.total) {
    throw new Error("Cash received is less than the sale total.");
}
        const transactionId = crypto.randomUUID();

        const offlineSale = {
            device_transaction_id: transactionId,
            device_id: device.device_id,
            register_id: device.register_id,
            cashier_id: profile.id,
            p_items: saleItems,
            cash_received: Number(cash),
            vat_registered: vatSettings?.vat_registered === true,
            vat_pricing_mode: vatSettings?.vat_pricing_mode || "exclusive",
            standard_vat_rate: Number(vatSettings?.standard_vat_rate || 0),
            sync_status: "pending",
            created_at: new Date().toISOString()
        };

        // Save locally. No internet connection is required.
        await saveOfflineSale(offlineSale);
 // Reduce locally saved stock after recording the sale.
for (const item of saleItems) {
    const product = products.find(
        p => String(p.id) === String(item.product_id)
    );

    if (product) {
        product.quantity = Math.max(
            0,
            Number(product.quantity || 0) - item.quantity
        );

        if (product.stock_quantity != null) {
            product.stock_quantity = Math.max(
                0,
                Number(product.stock_quantity) - item.quantity
            );
        }
    }
}


await saveOfflineProducts(products);
renderProducts();

// Build the offline receipt before clearing the cart.
    const receiptItems = buildReceiptItems();
    
    
    



lastReceipt = {
    receipt_number: transactionId,
    items: receiptItems,
    subtotal: totals.subtotal,
    discount: totals.discount,
    total_amount: totals.total,
    cash_received: Number(cash),
    change_amount: Number(cash) - totals.total,
    payment_method: "cash",
    created_at: new Date().toISOString(),
    vat_registered: vatSettings?.vat_registered === true,
    vat_pricing_mode: vatSettings?.vat_pricing_mode || "exclusive",
    tax: totals.tax,
};

showReceipt(lastReceipt);

cart = [];
renderCart();

if ($("checkoutForm")) {
    $("checkoutForm").reset();
}
if ($("checkoutCustomerTpin")) {
    $("checkoutCustomerTpin").value = "";
}
message(
    "Offline cash sale saved successfully. Receipt is ready to print."
);


        if ($("checkoutForm")) {
            $("checkoutForm").reset();
        }

        message(
            "Cash sale saved offline. It is waiting to sync when internet returns."
        );

    } catch (error) {
        console.error("Offline sale error:", error);
        message(error.message || "Could not save offline sale.", true);
    }
}

async function completeCashSale(event) {
    if (event) event.preventDefault();
    if (event) event.preventDefault();
    if (isOfflineSession) {
    const method = $("checkoutPaymentMethod")?.value || "cash";

    if (method !== "cash") {
        return message(
            "Only cash sales are available offline.",
            true
        );
    }

    const cash = Number($("cashReceived")?.value);

    if (!Number.isFinite(cash) || cash < 0) {
        return message("Enter a valid cash amount.", true);
    }

    return completeOfflineCashSale(cash);
        }

    if (!cart.length) {
        return message("Your cart is empty.", true);
    }

    const method = $("checkoutPaymentMethod")?.value || "cash";

    // Electronic payments are not yet connected to provider APIs.
    if (method !== "cash") {
        return message(
            "Electronic payment processing is not yet available. Please use cash.",
            true
        );
    }

    const cash = Number($("cashReceived")?.value);

    if (!Number.isFinite(cash) || cash < 0) {
        return message("Enter a valid cash amount.", true);
    }

    const button = document.querySelector(
        '#checkoutForm button[type="submit"]'
    );

    if (button) {
        button.disabled = true;
        button.textContent = "Processing...";
    }

    try {
        const { data: register, error: registerError } =
            await db.rpc("smartpos_get_my_register");

        if (registerError) throw registerError;

        const registerId =
    typeof register === "string"
        ? register
        : register?.id ||
          register?.register_id ||
          (Array.isArray(register)
              ? register[0]?.id || register[0]
              : null);
        if (!registerId) {
            throw new Error("No active register was found.");
        }

        
const saleItems = cart.map(item => ({
    product_id: item.id,
    quantity: Number(item.quantity),
    discount: Number(item.discount || 0),
    unit_price: Number(item.selling_price),
    tax_rate: Number(item.tax_rate || 0)
}));


            const receiptItems = buildReceiptItems();
            

        const { data, error } = await db.rpc(
            "smartpos_process_cash_sale_for_customer",
            {
                p_register_id: registerId,
                p_items: saleItems,
                p_cash_received: cash,
                p_customer_id: $("checkoutCustomer")?.value || null,
                p_customer_tpin: $("checkoutCustomerTpin")?.value.trim() || null
            }
        );

        if (error) throw error;

        if (!data || data.success === false) {
            throw new Error(data?.message || "Sale could not be completed.");
        }

        lastReceipt = {
            ...data,
            cash_received: cash,
            items: receiptItems
        };

        cart = [];
        renderCart();

        if ($("checkoutForm")) {
            $("checkoutForm").reset();
        }

        updateCheckoutPaymentFields();

        showReceipt(lastReceipt);

        message("Cash sale completed successfully.");

        await loadProducts();

        if (typeof loadSalesHistory === "function") {
            await loadSalesHistory();
        }

    } catch (error) {
        console.error("Checkout error:", error);
        message(error.message || "Could not complete sale.", true);

    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = "Complete Sale";
        }
    }
}

/* ---------- RECEIPT ---------- */


function showReceipt(data) {
    const area = $("receiptArea");

    if (!area) {
        console.error("Receipt area was not found.");
        return;
    }

    const totals = calculateReceiptTotals(data);

    const registered = data.vat_registered === true;
    const pricingMode = data.vat_pricing_mode || "exclusive";

    const subtotal = Number(data.subtotal ?? totals.subtotal);
    const discount = Number(data.discount ?? totals.discount);
    const tax = Number(data.tax || 0);
    const total = Number(data.total_amount ?? data.total ?? 0);

    const tpinReceiptLine =
        data.customer_tpin_verified === true &&
        /^\*{6}[0-9]{4}$/.test(data.customer_tpin_masked || "")
        ? `<p>Business TPIN: ${escapeHTML(data.customer_tpin_masked)}</p>
           <p>TPIN Status: Verified</p>`
        : "";

    const vatReceiptLine = registered
        ? `<p>VAT ${pricingMode === "inclusive" ? "(included)" : ""}: ${money(tax)}</p>`
        : "";

    area.innerHTML = `
        <div class="receipt">
            <h2>Nexora Digital</h2>
            <h3>SmartPOS</h3>
            <p>Sales Receipt</p>

            <p>
                Receipt:
                ${escapeHTML(data.receipt_number || data.sale_id || "-")}
            </p>

            ${tpinReceiptLine}

            <hr>

            ${(data.items || []).map(item => `
                <div>
                    <strong>${escapeHTML(item.product_name)}</strong>
                    <p>${Number(item.quantity)} × ${money(item.unit_price)}</p>
                    <p>Discount: ${Number(item.discount_percent || 0)}%</p>
                    <p>Discount amount: ${money(item.discount)}</p>
                    <p>Line total: ${money(item.line_total)}</p>
                </div>
            `).join("")}

            <hr>

            <p>Subtotal: ${money(subtotal)}</p>
            <p>Discount: ${money(discount)}</p>
            ${vatReceiptLine}

            <h3 class="receipt-grand-total">
                TOTAL: ${money(total)}
            </h3>

            <p>Cash received: ${money(data.cash_received)}</p>

            <p>
                Change:
                ${money(data.change_amount ??
                    (Number(data.cash_received || 0) - total))}
            </p>

            <p>Thank you for shopping with us.</p>

            <button onclick="window.print()">Print Receipt</button>
        </div>
    `;

    area.style.display = "block";
}


function calculateReceiptTotals(data) {
    const items = data.items || [];

    return items.reduce((totals, item) => {
        totals.subtotal += Number(item.subtotal || 0);
        totals.discount += Number(item.discount || 0);
        return totals;
    }, {
        subtotal: 0,
        discount: 0
    });
}

/* ========== END OF PART 2 ========== */

/* =====================================================
   PART 3: SALES HISTORY, REFUNDS AND PAYMENTS
===================================================== */

/* ---------- SALES HISTORY ---------- */



async function loadSalesHistory() {
    const area = $("salesHistory");
    if (!area) return;

    area.innerHTML = "<p>Loading sales history...</p>";

    try {
        let onlineSales = [];
        let usingCachedHistory = false;

        // First try to retrieve the latest server history.
        if (navigator.onLine && !isOfflineSession) {
            try {
                const { data, error } = await db.rpc(
                    "smartpos_get_sales_with_payments"
                );

                if (error) throw error;

                onlineSales = Array.isArray(data) ? data : [];

                await saveOfflineSnapshot(
                    "sales_history",
                    onlineSales
                );

            } catch (error) {
                console.warn(
                    "Could not refresh sales history:",
                    error
                );

                usingCachedHistory = true;
            }
        } else {
            usingCachedHistory = true;
        }

        // Use previously saved online history when offline.
        if (usingCachedHistory) {
            const savedHistory = await getOfflineSnapshot(
                "sales_history"
            );

            onlineSales = Array.isArray(savedHistory)
                ? savedHistory
                : [];
        }

        // Also retrieve sales made offline on this device.
        const offlineSales = await getOfflineSales();
        console.log("SALES HISTORY DIAGNOSTIC:", {
    offlineSession: isOfflineSession,
    onlineStatus: navigator.onLine,
    offlineSalesCount: offlineSales.length,
    offlineSales: offlineSales
});
        const knownReceipts = new Set(
            onlineSales.map(sale =>
                String(sale.receipt_number || "")
            )
        );

        const extraOfflineSales = offlineSales.filter(sale => {
            const transactionId = String(
                sale.device_transaction_id || ""
            );

            const serverReceipt = String(
                sale.server_response?.receipt_number || ""
            );

            return (
                !knownReceipts.has(transactionId) &&
                !knownReceipts.has(serverReceipt)
            );
        });

        const onlineHTML = onlineSales.map(sale => `
            <div class="card">
                <h3>Receipt: ${escapeHTML(sale.receipt_number || "-")}</h3>
                <p>Transaction: Sale</p>
                <p>Date & Time: ${new Date(sale.sale_date).toLocaleString()}</p>
                <p>Cashier: ${escapeHTML(sale.cashier_name || "Unknown")}</p>
                <p>Payment Method: ${escapeHTML(sale.payment_method || "-")}</p>
                <p>Payment Status: ${escapeHTML(sale.payment_status || "-")}</p>
                <p>Payment Amount: ${money(sale.payment_amount)}</p>
                <p>Reference: ${escapeHTML(sale.transaction_reference || "-")}</p>
                <p>Sale Status: ${escapeHTML(sale.sale_status || "-")}</p>
                <h3>Total: ${money(sale.total_amount)}</h3>

                <button onclick="prepareRefund('${escapeHTML(sale.receipt_number || "")}')">
                    Find for Refund
                </button>
            </div>
        `).join("");

        const offlineHTML = extraOfflineSales.map(sale => {
            const items = sale.p_items || [];

            const total = items.reduce((sum, item) => {
                const subtotal =
                    Number(item.unit_price || 0) *
                    Number(item.quantity || 0);

                const discount =
                    subtotal *
                    Number(item.discount || 0) / 100;

                return sum + subtotal - discount;
            }, 0);

            const statusLabels = {
                pending: "Waiting to sync",
                failed: "Sync failed",
                conflict: "Needs review",
                synced: "Synced"
            };

            return `
                <div class="card">
                    <h3>Receipt: ${escapeHTML(sale.device_transaction_id || "-")}</h3>
                    <p>Transaction: Offline cash sale</p>
                    <p>Date & Time: ${new Date(sale.created_at).toLocaleString()}</p>
                    <p>Cashier: ${escapeHTML(sale.cashier_id || "Unknown")}</p>
                    <p>Payment Method: Cash</p>
                    <p>Sync Status: ${escapeHTML(statusLabels[sale.sync_status] || sale.sync_status || "Unknown")}</p>
                    <p>Cash Received: ${money(sale.cash_received || 0)}</p>
                    <h3>Total: ${money(total)}</h3>
                </div>
            `;
        }).join("");

        if (!onlineHTML && !offlineHTML) {
            area.innerHTML = "<p>No sales found on this device yet.</p>";
            return;
        }

        area.innerHTML = `
            ${usingCachedHistory ? `
                <p><strong>Showing saved sales history. Connect to the internet to refresh.</strong></p>
            ` : ""}

            ${onlineHTML}

            ${offlineHTML ? `
                <h3>Offline Sales</h3>
                ${offlineHTML}
            ` : ""}
        `;

    } catch (error) {
        console.error("Sales history error:", error);
        area.innerHTML = "<p>Could not load saved sales history.</p>";
        message(error.message, true);
    }
}


function prepareRefund(receiptNumber) {
    if ($("refundReceipt")) {
        $("refundReceipt").value = receiptNumber;
    }

    showPage("refunds");
    findRefundSale();
}

/* ---------- REFUND LOOKUP ---------- */

async function findRefundSale() {
    const receipt = $("refundReceipt")?.value.trim();
    const area = $("refundSaleDetails");

    if (!receipt || !area) {
        return message("Enter a receipt number.", true);
    }

    area.innerHTML = "<p>Searching for sale...</p>";

    try {
        const { data: sales, error } = await db.rpc("smartpos_get_sales");

        if (error) throw error;

        const sale = (sales || []).find(
            item => String(item.receipt_number) === receipt
        );

        if (!sale) {
            area.innerHTML = "<p>Sale not found.</p>";
            return;
        }

        const { data, error: detailsError } = await db.rpc(
    "smartpos_get_sale_refund_details",
    {
        p_sale_id: sale.sale_id
    }
);
        

        if (detailsError) throw detailsError;

        window.refundSaleData = data;

        if (!data.items || data.items.length === 0) {
            area.innerHTML = "<p>No sale items found.</p>";
            return;
        }

        if (!data.payments || data.payments.length === 0) {
            area.innerHTML = "<p>No confirmed payments found for this sale.</p>";
            return;
        }

        area.innerHTML = `
            <h3>Receipt: ${escapeHTML(data.receipt_number)}</h3>
            <p>Total: ${money(data.total_amount)}</p>

            <h4>Select products to refund</h4>

            ${data.items.map((item, index) => `
                <div class="card">
                    <label>
                        <input type="checkbox"
                            id="refundItem${index}"
                            onchange="toggleRefundQuantity(${index})">
                        ${escapeHTML(item.product_name)}
                    </label>

                    <p>SKU: ${escapeHTML(item.sku || "-")}</p>
                    <p>Sold quantity: ${item.quantity}</p>
                    <p>Already reserved: ${item.reserved_quantity}</p>
                    <p>Remaining refundable: ${item.remaining_quantity}</p>
                    <p>Line total: ${money(item.line_total)}</p>

                    <input type="number"
                        id="refundQty${index}"
                        min="0"
                        max="${Number(item.remaining_quantity || 0)}"
                        step="0.01"
                        value="0"
                        disabled>
                </div>
            `).join("")}

            <h4>Refund payment method</h4>

            <select id="refundPayment">
                ${data.payments.map(payment => `
                    <option value="${escapeHTML(payment.payment_id)}">
                        ${escapeHTML(payment.payment_method)}
                        - ${money(payment.amount)}
                    </option>
                `).join("")}
            </select>

            <label>Reason for refund</label>
            <textarea id="refundReason"
                placeholder="Explain why the customer wants a refund"></textarea>

            <button onclick="submitRefundRequest()">
                Submit Refund Request
            </button>
        `;

    } catch (error) {
        console.error("Refund lookup error:", error);
        area.innerHTML = "";
        message(error.message, true);
    }
}

function toggleRefundQuantity(index) {
    const checkbox = $("refundItem" + index);
    const quantity = $("refundQty" + index);

    if (!checkbox || !quantity) return;

    quantity.disabled = !checkbox.checked;

    if (!checkbox.checked) {
        quantity.value = 0;
    }
}

/* ---------- SUBMIT REFUND REQUEST ---------- */

async function submitRefundRequest() {
    const data = window.refundSaleData;

    if (!data) {
        return message("Find a sale first.", true);
    }

    const paymentId = $("refundPayment")?.value;
    const reason = $("refundReason")?.value.trim();

    if (!paymentId) {
        return message("Select a payment method.", true);
    }

    if (!reason) {
        return message("Enter a reason for the refund.", true);
    }

    const items = data.items.map((item, index) => ({
        sale_item_id: item.sale_item_id,
        quantity: Number($("refundQty" + index)?.value || 0)
    })).filter((item, index) =>
        $("refundItem" + index)?.checked && item.quantity > 0
    );

    if (!items.length) {
        return message("Select at least one product and quantity.", true);
    }

    for (const item of items) {
        const original = data.items.find(
            product => product.sale_item_id === item.sale_item_id
        );

        if (!Number.isFinite(item.quantity) ||
            item.quantity > Number(original.quantity)) {
            return message("Check the refund quantities.", true);
        }
    }

    const button = document.querySelector(
        '[onclick="submitRefundRequest()"]'
    );

    if (button) button.disabled = true;

    try {
        const { data: result, error } = await db.rpc(
            "smartpos_request_refund",
            {
                p_sale_id: data.sale_id,
                p_payment_id: paymentId,
                p_items: items,
                p_reason: reason
            }
        );

        if (error) throw error;

        message("Refund request submitted successfully.");

        window.refundSaleData = null;

        if ($("refundSaleDetails")) {
            $("refundSaleDetails").innerHTML = "";
        }

        if ($("refundReason")) {
            $("refundReason").value = "";
        }

        await loadRefunds();

    } catch (error) {
        console.error("Refund request error:", error);
        message(error.message, true);

    } finally {
        if (button) button.disabled = false;
    }
}

/* ---------- REFUND LIST ---------- */


async function loadRefunds() {
    const area = $("refundsList");
    if (!area) return;

    area.innerHTML = "<p>Loading refunds...</p>";

    try {
        const { data, error } = await db.rpc("smartpos_get_refunds");

        if (error) throw error;

        if (!data || data.length === 0) {
            area.innerHTML = "<p>No refund requests found.</p>";
            return;
        }

        const canApprove =
            profile &&
            ["admin", "manager"].includes(profile.role);

        const refundCards = await Promise.all(
            data.map(async refund => {
                let itemsHTML = "";

                if (
                    canApprove &&
                    ["approved", "completed"].includes(refund.status)
                ) {
                    const { data: items, error: itemsError } =
                        await db.rpc("smartpos_get_refund_items", {
                            p_refund_id: refund.id
                        });

                    if (itemsError) throw itemsError;

                    itemsHTML = `
                        <h4>Returned Products</h4>
                        ${(items || []).map(item => `
                            <div class="card">
                                <p><strong>${escapeHTML(item.product_name || "Product")}</strong></p>
                                <p>Quantity: ${Number(item.quantity)}</p>
                                <p>Refund amount: ${money(item.refund_amount)}</p>

                                ${
                                    item.goods_received
                                    ? `<p>Stock received: Yes</p>`
                                    : `
                                        <button
                                            onclick="receiveRefundStock('${item.id}')">
                                            Receive Returned Stock
                                        </button>
                                    `
                                }
                            </div>
                        `).join("")}
                    `;
                }

                return `
                    <div class="card">
                        <h3>Refund ${escapeHTML(refund.id)}</h3>

                        <p>Sale: ${escapeHTML(refund.sale_id)}</p>
                        <p>Amount: ${money(refund.refund_amount)}</p>
                        <p>Reason: ${escapeHTML(refund.reason || "-")}</p>
                        <p>Status: ${escapeHTML(refund.status)}</p>
                        <p>Date: ${new Date(refund.created_at).toLocaleString()}</p>

                        ${canApprove && refund.status === "pending" ? `
                            <button onclick="approveRefund('${refund.id}')">
                                Approve
                            </button>
                            <button onclick="rejectRefund('${refund.id}')">
                                Reject
                            </button>
                        ` : ""}

                        ${canApprove && refund.status === "approved" ? `
                            <button onclick="completeRefund('${refund.id}')">
                                Complete Refund
                            </button>
                        ` : ""}

                        ${itemsHTML}
                    </div>
                `;
            })
        );

        area.innerHTML = refundCards.join("");

    } catch (error) {
        console.error("Refund loading error:", error);
        area.innerHTML = "";
        message(error.message, true);
    }
}


/* RECEIVE RETURNED STOCK */

async function receiveRefundStock(refundItemId) {
    if (!refundItemId) {
        return message("Refund item ID is missing.", true);
    }

    if (!confirm("Confirm that the returned goods have physically been received?")) {
        return;
    }

    try {
        const { data, error } = await db.rpc(
            "smartpos_receive_refund_stock",
            {
                p_refund_item_id: refundItemId
            }
        );

        if (error) throw error;

        if (data !== true) {
            throw new Error("Stock receiving was not confirmed.");
        }

        message("Returned goods received and stock restored successfully.");

        await loadProducts();
        await loadRefunds();

    } catch (error) {
        console.error("Refund stock receiving error:", error);
        message(error.message, true);
    }
}

/* ---------- APPROVE REFUND ---------- */

async function approveRefund(refundId) {
    if (!profile || !["admin", "manager"].includes(profile.role)) {
        return message("Manager or admin access required.", true);
    }

    if (!confirm("Approve this refund request?")) return;

    try {
        const { error } = await db.rpc(
            "smartpos_approve_refund",
            { p_refund_id: refundId }
        );

        if (error) throw error;

        message("Refund approved.");
        await loadRefunds();

    } catch (error) {
        message(error.message, true);
    }
}

/* ---------- REJECT REFUND ---------- */

async function rejectRefund(refundId) {
    if (!profile || !["admin", "manager"].includes(profile.role)) {
        return message("Manager or admin access required.", true);
    }

    const reason = prompt("Enter the reason for rejecting this refund:");

    if (reason === null) return;

    if (!reason.trim()) {
        return message("A rejection reason is required.", true);
    }

    try {
        const { error } = await db.rpc(
            "smartpos_reject_refund",
            {
                p_refund_id: refundId,
                p_reason: reason.trim()
            }
        );

        if (error) throw error;

        message("Refund rejected.");
        await loadRefunds();

    } catch (error) {
        message(error.message, true);
    }
}

/* ---------- COMPLETE REFUND ---------- */

async function completeRefund(refundId) {
    if (!profile || !["admin", "manager"].includes(profile.role)) {
        return message("Manager or admin access required.", true);
    }

    if (!confirm("Confirm that the customer has received the refund?")) {
        return;
    }

    try {
        const { error } = await db.rpc(
            "smartpos_complete_refund",
            { p_refund_id: refundId }
        );

        if (error) throw error;

        message("Refund marked as completed.");
        await loadRefunds();

    } catch (error) {
        message(error.message, true);
    }
}

/* ---------- PAYMENT RECORDS ---------- */

async function loadPayments() {
    const area = $("paymentList");
    if (!area) return;

    area.innerHTML = "<p>Loading payments...</p>";

    try {
        const { data, error } = await db.rpc("smartpos_get_payments");

        if (error) throw error;

        if (!data || data.length === 0) {
            area.innerHTML = "<p>No payment records found.</p>";
            return;
        }

        const canVerify =
            profile &&
            ["admin", "manager"].includes(profile.role);

        area.innerHTML = data.map(payment => `
            <div class="card">
                <strong>Payment Record</strong>
                <p>Payment ID: ${escapeHTML(payment.id)}</p>
                <p>Sale ID: ${escapeHTML(payment.sale_id)}</p>
                <p>Method: ${escapeHTML(payment.payment_method)}</p>
                <p>Amount: ${money(payment.amount)}</p>
                <p>Status: ${escapeHTML(payment.payment_status)}</p>
                <p>Reference: ${escapeHTML(payment.transaction_reference || "-")}</p>
                <p>Date: ${new Date(payment.created_at).toLocaleString()}</p>

                ${canVerify && payment.payment_status === "pending" ? `
                    <button onclick="confirmPayment('${payment.id}')">
                        Verify Payment
                    </button>
                ` : ""}
            </div>
        `).join("");

    } catch (error) {
        console.error("Payment loading error:", error);
        area.innerHTML = "";
        message(error.message, true);
    }
}

/* ---------- VERIFY PAYMENT ---------- */

async function confirmPayment(paymentId) {
    if (!profile || !["admin", "manager"].includes(profile.role)) {
        return message("Manager or admin access required.", true);
    }

    const reference = prompt(
        "Enter the actual transaction reference to verify this payment:"
    );

    if (reference === null) return;

    if (!reference.trim()) {
        return message("Transaction reference is required.", true);
    }

    if (!confirm("Have you verified that this payment was actually received?")) {
        return;
    }

    try {
        const { data, error } = await db.rpc(
            "smartpos_confirm_payment",
            {
                p_payment_id: paymentId,
                p_reference: reference.trim()
            }
        );

        if (error) throw error;

        if (data !== true) {
            return message("Payment verification was not confirmed.", true);
        }

        message("Payment verified successfully.");
        await loadPayments();

    } catch (error) {
        message(error.message, true);
    }
}

/* ========== END OF PART 3 ========== */

/* =====================================================
   PART 4: NAVIGATION, DASHBOARD AND ANALYTICS
===================================================== */

/* ---------- ROLE PERMISSIONS ---------- */

const PAGE_PERMISSIONS = {
    overview: ["admin", "manager", "cashier"],
    pos: ["admin", "manager", "cashier"],
    products: ["admin", "manager"],
    inventory: ["admin", "manager"],
    sales: ["admin", "manager", "cashier"],
    refunds: ["admin", "manager", "cashier"],
    payments: ["admin", "manager"],
    employees: ["admin"],
    branches: ["admin"],
    reports: ["admin", "manager"],
    lowstock: ["admin", "manager"],
    analytics: ["admin", "manager"],
    settings: ["admin"],
    history: ["admin", "manager", "cashier"],
    customers: ["admin", "manager", "cashier"]
};

/* ---------- PAGE NAVIGATION ---------- */


function showPage(page) {
    if (!profile) {
        return message("Please sign in first.", true);
    }

    const allowedRoles = PAGE_PERMISSIONS[page];
    if (isOfflineSession) {
    const offlineAllowedPages = Object.keys(PAGE_PERMISSIONS);

    if (!offlineAllowedPages.includes(page)) {
        return message("Page not found.", true);
    }
    }
  
    if (!allowedRoles) {
        return message("Page not found.", true);
    }

    if (!allowedRoles.includes(profile.role)) {
        return message("You do not have permission to access this page.", true);
    }

    // Hide all dashboard page sections.
    document.querySelectorAll("section[data-page]").forEach(section => {
        section.style.display = "none";
    });

    // Find the section using its data-page attribute.
    const target = document.querySelector(
        `section[data-page="${page}"]`
    );

    if (!target) {
        return message("Page section not found: " + page, true);
    }

    target.style.display = "block";

    // Highlight the selected navigation button.
    document.querySelectorAll("button[data-page]").forEach(button => {
        button.classList.toggle(
            "active",
            button.dataset.page === page
        );
    });

    clearMessage();

    switch (page) {
        case "pos":
             loadProducts();
             loadCheckoutCustomers();
             break;

        case "products":
        case "inventory":
              loadProducts();
              break;
        
        case "sales":
             loadProducts();
             loadCheckoutCustomers();
             break;

        case "history":
              loadSalesHistory();
              break;

        case "refunds":
            loadRefunds();
            break;

        case "payments":
            loadPayments();
            break;

        case "customers":
           loadCustomers();
           break; 
        
        case "employees":
    if (typeof loadBranches === "function") {
        loadBranches();
    }

    if (typeof loadEmployees === "function") {
        loadEmployees();
    }
    break;
    
        
        case "branches":
            if (typeof loadBranches === "function") loadBranches();
            break;

        case "reports":
            if (typeof loadDailyReport === "function") loadDailyReport();
            break;

        case "lowstock":
            if (typeof loadLowStock === "function") loadLowStock();
            break;

        case "analytics":
            loadAnalytics();
            break;
    }
}

/* ---------- NAVIGATION BUTTONS ---------- */


function initialiseNavigation() {
    document.querySelectorAll("button[data-page]").forEach(button => {
        button.addEventListener("click", () => {
            showPage(button.dataset.page);
        });
    });
}


/* ---------- DASHBOARD ANALYTICS ---------- */

/*
  Analytics must use verified, tenant-scoped database
  data. No sample figures are inserted here.

  The charts will be connected after we verify the
  actual report RPCs and their returned data structure.
*/

function loadAnalytics() {
    const area = $("analyticsContent");

    if (!area) return;

    area.innerHTML = `
        <div class="card">
            <h3>Business Analytics</h3>
            <p>Analytics dashboard is ready for live data integration.</p>
            <p>Charts will display verified sales, payments,
            inventory and profit information.</p>
        </div>
    `;
}

/* ---------- DATE FILTER HELPER ---------- */

function getReportDateRange(period) {
    const end = new Date();
    const start = new Date(end);

    if (period === "today") {
        start.setHours(0, 0, 0, 0);
    } else if (period === "week") {
        start.setDate(start.getDate() - 6);
        start.setHours(0, 0, 0, 0);
    } else if (period === "month") {
        start.setDate(1);
        start.setHours(0, 0, 0, 0);
    }

    return {
        start: start.toISOString(),
        end: end.toISOString()
    };
}


async function syncOfflineSales() {
    if (
        offlineSyncInProgress ||
        !navigator.onLine ||
        !profile ||
        isOfflineSession
    ) {
        return;
    }

    offlineSyncInProgress = true;

    let syncedCount = 0;

    try {
        message("Checking pending offline sales...");

        // Confirm the correct employee is signed in online.
        const { data: sessionData, error: sessionError } =
            await db.auth.getSession();

        if (sessionError) throw sessionError;

        const session = sessionData?.session;

        if (!session || session.user.id !== profile.id) {
            message(
                "Please sign in online with the same employee account used for the offline sales.",
                true
            );
            return;
        }

        // Read existing sales. Never delete or reset this storage.
        const sales = await getOfflineSales();

        const pendingSales = sales.filter(sale =>
            sale.sync_status === "pending" ||
            sale.sync_status === "failed"
        );

        if (!pendingSales.length) {
            message("No pending offline sales found.");
            return;
        }

        message(
            pendingSales.length +
            " offline sales found. Preparing synchronisation..."
        );

        // Reuse the terminal's existing registered credentials.
        const device = await ensureSmartPOSDevice();

        if (!device.device_id || !device.device_token) {
            throw new Error("Terminal device credentials are incomplete.");
        }

        for (const sale of pendingSales) {
            if (!navigator.onLine) {
                message("Internet disconnected. Remaining sales are saved.");
                break;
            }

            try {
                if (
                    !sale.device_transaction_id ||
                    !Array.isArray(sale.p_items) ||
                    !sale.p_items.length
                ) {
                    throw new Error(
                        "Offline sale has incomplete transaction information."
                    );
                }

                message(
                    "Synchronising sale " +
                    (syncedCount + 1) +
                    " of " +
                    pendingSales.length + "..."
                );

                const { data, error } = await db.rpc(
                    "smartpos_sync_offline_cash_sale",
                    {
                        p_device_id: device.device_id,
                        p_device_token: device.device_token,
                        p_device_transaction_id:
                        sale.device_transaction_id,
                        p_items: sale.p_items.map(item => ({
                          ...item,
                        _vat_registered: sale.vat_registered,
                        _vat_pricing_mode: sale.vat_pricing_mode,
                        _standard_vat_rate: sale.standard_vat_rate
})),
                        p_cash_received: sale.cash_received
                    }
                );

                if (error) throw error;

                if (data?.success === true) {

                    // Mark locally only after server confirmation.
                    await updateOfflineSale(
                        sale.device_transaction_id,
                        {
                            sync_status: "synced",
                            server_response: data,
                            synced_at: new Date().toISOString(),
                            last_error: null
                        }
                    );

                    syncedCount++;

                } else if (data?.status === "conflict") {

                    await updateOfflineSale(
                        sale.device_transaction_id,
                        {
                            sync_status: "conflict",
                            last_error:
                                data.message || "Sale needs review."
                        }
                    );

                } else {
                    throw new Error(
                        data?.message ||
                        "Server did not confirm this sale."
                    );
                }

            } catch (saleError) {
                console.error(
                    "SALE SYNC ERROR:",
                    sale.device_transaction_id,
                    saleError
                );

                // Keep the sale locally for another attempt.
                await updateOfflineSale(
                    sale.device_transaction_id,
                    {
                        sync_status: "pending",
                        last_error:
                            saleError.message || "Synchronisation failed."
                    }
                );
            }
        }

        if (syncedCount > 0) {

            message(
                syncedCount +
                " offline sale(s) successfully synchronised."
            );

            // Refresh server stock after confirmed uploads.
            await loadProducts();

            // Refresh Sales History with the newly uploaded sales.
            if (typeof loadSalesHistory === "function") {
                await loadSalesHistory();
            }

            // Refresh the report using the updated server records.
            if (
                typeof loadDailyReport === "function" &&
                ["admin", "manager"].includes(profile.role)
            ) {
                await loadDailyReport();
            }
        }

        const remainingSales = (await getOfflineSales()).filter(
            sale =>
                sale.sync_status === "pending" ||
                sale.sync_status === "failed"
        );

        if (remainingSales.length > 0) {
            message(
                syncedCount + " synchronised. " +
                remainingSales.length +
                " sale(s) are still waiting for synchronisation.",
                true
            );
        }

    } catch (error) {
        console.error("OFFLINE SYNCHRONISATION ERROR:", error);

        message(
            "Synchronisation problem: " +
            (error.message || "Please try again."),
            true
        );

    } finally {
        offlineSyncInProgress = false;
    }
}



/* ---------- CONNECTION STATUS ---------- */



async function checkConnection() {
    const status = $("connectionStatus");

    if (!status) return;

    if (!navigator.onLine) {
        status.textContent = "Offline";
        status.style.color = "red";
        return;
    }

    try {
        const { error } = await db.auth.getSession();

        if (error) throw error;

        status.textContent = "Connected";
        status.style.color = "green";

        // Attempt to upload pending offline sales.
        await syncOfflineSales();

    } catch (error) {
        status.textContent = "Connection problem";
        status.style.color = "red";

        console.error("Connection check:", error);
    }
}

window.addEventListener("online", checkConnection);
window.addEventListener("offline", checkConnection);

checkConnection();
/* ---------- STARTUP NAVIGATION ---------- */

/* ========== END OF PART 4 ========== */
/* ---------- FORM CONNECTIONS ---------- */

function connectSmartPOSForms() {
    const productForm = $("productForm");
    const stockForm = $("stockForm");
    const checkoutForm = $("checkoutForm");
    const offlineLoginButton = $("offlineLoginButton");
    const saveOfflinePinButton = $("saveOfflinePinButton");

    console.log(
        "Offline login button found:",
        !!offlineLoginButton
    );

    if (saveOfflinePinButton) {
        saveOfflinePinButton.onclick = handleSaveOfflinePIN;
    }

    if (offlineLoginButton) {
        offlineLoginButton.onclick = async function () {
            console.log("BUTTON CLICKED");
          alert("BUTTON CLICKED");

            try {
                await loginOffline();
          alert("NOW CALLING LOGIN OFFLINE");
            } catch (error) {
                console.error("OFFLINE LOGIN ERROR:", error);
                message(error.message || "Offline login failed.", true);
            }
        };
    }

    if (productForm) {
        productForm.onsubmit = createProduct;
    }

    if (stockForm) {
        stockForm.onsubmit = receiveStock;
    }

    if (checkoutForm) {
        checkoutForm.onsubmit = completeCashSale;
    }
}

if (document.readyState === "loading") {
    document.addEventListener(
        "DOMContentLoaded",
        connectSmartPOSForms
    );
} else {
    connectSmartPOSForms();
}


async function loadLowStock() {
    const area = $("lowStockList");

    if (!area) {
        console.error("lowStockList element not found.");
        return;
    }

    area.innerHTML = "<p>Checking inventory alerts...</p>";

    try {
        const { data, error } = await db
            .from("stock_levels")
            .select(`
                quantity,
                reserved_quantity,
                branch_id,
                products!inner (
                    id,
                    product_name,
                    sku,
                    low_stock_level,
                    track_stock,
                    active,
                    store_id
                )
            `)
            .eq("store_id", profile.store_id);

        if (error) throw error;

        let records = data || [];

        if (profile.role !== "admin") {
            records = records.filter(
                item => item.branch_id === profile.branch_id
            );
        }

        const alerts = records.filter(item => {
            const product = item.products;

            if (!product || !product.track_stock || !product.active) {
                return false;
            }

            const available =
                Number(item.quantity || 0) -
                Number(item.reserved_quantity || 0);

            return available <= Number(product.low_stock_level || 0);
        });

        if (!alerts.length) {
            area.innerHTML = "<p>No low-stock alerts. Inventory levels look good!</p>";
            return;
        }

        area.innerHTML = alerts.map(item => {
            const product = item.products;

            const available =
                Number(item.quantity || 0) -
                Number(item.reserved_quantity || 0);

            return `
                <div class="card">
                    <h3>${escapeHTML(product.product_name)}</h3>
                    <p>SKU: ${escapeHTML(product.sku || "-")}</p>
                    <p>Available stock: ${available}</p>
                    <p>Alert threshold: ${Number(product.low_stock_level || 0)}</p>
                    <p>Branch: ${escapeHTML(item.branch_id)}</p>
                    <p style="color:red;font-weight:bold;">
                        ${available <= 0 ? "OUT OF STOCK" : "LOW STOCK"}
                    </p>
                </div>
            `;
        }).join("");

    } catch (error) {
        console.error("Inventory alert error:", error);
        area.innerHTML = "<p>Unable to load inventory alerts.</p>";
        message(error.message, true);
   } }




async function loadDailyReport() {
    const area = $("dailyReport");

    if (!area) {
        console.error("dailyReport element not found.");
        return;
    }

    area.innerHTML = "<p>Loading daily report...</p>";

    try {
        let data = null;
        let usingSavedReport = false;

        // Try to get a fresh report when connected.
        if (navigator.onLine && !isOfflineSession) {
            try {
                const result = await db.rpc(
                    "smartpos_get_daily_report"
                );

                if (result.error) throw result.error;

                if (!result.data) {
                    throw new Error("No daily report data was returned.");
                }

                data = {
                    ...result.data,
                    _saved_at: new Date().toISOString()
                };

                await saveOfflineSnapshot(
                    "daily_report",
                    data
                );

            } catch (error) {
                console.warn(
                    "Could not refresh daily report:",
                    error
                );

                usingSavedReport = true;
            }
        } else {
            usingSavedReport = true;
        }

        // Load the last saved report if online loading failed.
        if (usingSavedReport) {
            data = await getOfflineSnapshot("daily_report");
        }

        if (!data) {
            throw new Error(
                "No saved report is available. Connect to the internet and open the report first."
            );
        }

        const totalSales = Number(data.total_sales || 0);
        const transactions = Number(data.transaction_count || 0);
        const cashCollected = Number(data.cash_collected || 0);
        const products = data.best_products || [];

        const productHTML = products.length
            ? products.map((product, index) => `
                <div class="card">
                    <h4>${index + 1}. ${escapeHTML(product.product_name || "Product")}</h4>
                    <p>Units sold: ${Number(product.units_sold || 0)}</p>
                    <p>Revenue: ${money(product.revenue || 0)}</p>
                </div>
            `).join("")
            : "<p>No products sold in this report.</p>";

        let reportDate = "Previously saved report";

        if (data._saved_at) {
            reportDate = new Date(data._saved_at).toLocaleString(
                "en-ZM",
                { timeZone: "Africa/Lusaka" }
            );
        } else if (!usingSavedReport) {
            reportDate = new Date().toLocaleDateString(
                "en-ZM",
                {
                    timeZone: "Africa/Lusaka",
                    day: "numeric",
                    month: "long",
                    year: "numeric"
                }
            );
        }

        area.innerHTML = `
            <h2>Daily Sales Report</h2>
            <p>${usingSavedReport ? "Last saved: " : "Report date: "}${escapeHTML(reportDate)}</p>

            ${usingSavedReport ? `
                <div class="card">
                    <p><strong>Saved offline report</strong></p>
                    <p>These are the last figures saved while connected. They may not include newer offline sales.</p>
                </div>
            ` : ""}

            <div class="card">
                <h3>Total Sales</h3>
                <h2>${money(totalSales)}</h2>
            </div>

            <div class="card">
                <h3>Completed Transactions</h3>
                <h2>${transactions}</h2>
            </div>

            <div class="card">
                <h3>Cash Collected</h3>
                <h2>${money(cashCollected)}</h2>
            </div>

            <h3>Top 5 Best-Selling Products</h3>
            ${productHTML}
        `;

    } catch (error) {
        console.error("Daily report error:", error);
        area.innerHTML = "<p>Unable to load the daily report. Connect to the internet to create the first saved report.</p>";
        message(error.message, true);
    }
}



async function loadBranches() {
    const select = $("employeeBranchId");
    if (!select) return;

    select.innerHTML = '<option value="">Loading branches...</option>';

    const { data, error } = await db.rpc("smartpos_get_branches");

    if (error) {
        select.innerHTML = '<option value="">Unable to load branches</option>';
        return message(error.message, true);
    }

    if (!data || !data.length) {
        select.innerHTML = '<option value="">No active branches found</option>';
        return;
    }

    select.innerHTML =
        '<option value="">Choose branch</option>' +
        data.map(branch => `
            <option value="${escapeHTML(branch.id)}">
                ${escapeHTML(branch.branch_name)}
            </option>
        `).join("");
}
async function loadEmployees() {
    const area = $("employeeList");
    if (!area) return;

    area.innerHTML = "<p>Loading employees...</p>";

    const { data, error } = await db.rpc("smartpos_get_employees");

    if (error) {
        area.innerHTML = "<p>Unable to load employees.</p>";
        return message(error.message, true);
    }

    if (!data || !data.length) {
        area.innerHTML = "<p>No employees registered yet.</p>";
        return;
    }

    area.innerHTML = data.map(employee => `
        <div class="card">
            <strong>${escapeHTML(employee.full_name)}</strong>
            <p>Username: ${escapeHTML(employee.username)}</p>
            <p>Role: ${escapeHTML(employee.role)}</p>
            <p>Status: ${employee.active ? "Active" : "Inactive"}</p>
        </div>
    `).join("");
}

const employeeForm = $("employeeForm");

if (employeeForm) {
    employeeForm.addEventListener("submit", async function(event) {
        event.preventDefault();

        const email = $("employeeEmail")?.value.trim();
        const password = $("employeePassword")?.value;
        const fullName = $("employeeFullName")?.value.trim();
        const username = $("employeeUsername")?.value.trim();
        const role = $("employeeRole")?.value;
        const branchId = $("employeeBranchId")?.value;

        if (
            !email || !password || password.length < 8 ||
            !fullName || !username || !role || !branchId
        ) {
            return message(
                "Complete all fields. Password must be at least 8 characters.",
                true
            );
        }

        const submitButton = employeeForm.querySelector(
            'button[type="submit"]'
        );

        submitButton.disabled = true;
        submitButton.textContent = "Creating employee...";

        try {
            const { data, error } = await db.functions.invoke(
                "bright-function",
                {
                    body: {
                        email,
                        password,
                        full_name: fullName,
                        username,
                        role,
                        branch_id: branchId
                    }
                }
            );

            if (error) throw error;

            if (!data?.success) {
                throw new Error(
                    data?.error || "Employee creation failed."
                );
            }

            message("Employee account created successfully!");

            employeeForm.reset();

            await loadEmployees();
            await loadBranches();
          } catch (error) {
    console.error("Employee creation error:", error);

    let errorMessage = error.message;

    if (error.context) {
        try {
            const details = await error.context.json();
            errorMessage =
                details.error ||
                details.message ||
                errorMessage;
         
        } catch (error) {
            console.error("Employee creation error:", error);

            let errorMessage = error.message || "Unable to create employee.";

            if (error.context) {
                try {
                    const response = error.context.clone();
                    const rawDetails = await response.text();

                    try {
                        const details = JSON.parse(rawDetails);
                        errorMessage =
                            details.error ||
                            details.message ||
                            rawDetails ||
                            errorMessage;
                    } catch (ignored) {
                        if (rawDetails) errorMessage = rawDetails;
                    }
                } catch (ignored) {
                    console.log("Could not read server error details.");
                }
            }

            message(errorMessage, true);
        }

    }

    message(
        errorMessage || "Unable to create employee.",
        true
    );
        }
finally {
            submitButton.disabled = false;
            submitButton.textContent = "Add Employee";
        }
    });
}


async function loadInactiveProducts() {
    const area = $("inactiveProductList");
    if (!area) return;

    area.innerHTML = "<p>Loading inactive products...</p>";

    try {
        const { data, error } = await db.rpc(
            "smartpos_get_inactive_products"
        );

        if (error) throw error;

        if (!data || data.length === 0) {
            area.innerHTML = "<p>No inactive products.</p>";
            return;
        }

        area.innerHTML = data.map(product => `
            <div class="card">
                <strong>${escapeHTML(product.product_name)}</strong>
                <p>SKU: ${escapeHTML(product.sku || "-")}</p>
                <p>Stock: ${Number(product.quantity || 0)}</p>
                <button type="button"
                    onclick="toggleProductStatus('${product.id}', true)">
                    Reactivate Product
                </button>
            </div>
        `).join("");

    } catch (error) {
        console.error("Inactive products error:", error);
        area.innerHTML = "<p>Could not load inactive products.</p>";
    }
}


function getThemeStorageKey() {
    const userId = profile?.id || currentUser?.id || "default";
    return `smartpos_theme_${userId}`;
}

function selectTheme(theme) {
    const allowedThemes = [
        "main",
        "ocean",
        "emerald",
        "sunset",
        "midnight"
    ];

    if (!allowedThemes.includes(theme)) return;

    if (theme === "main") {
        document.body.removeAttribute("data-theme");
    } else {
        document.body.setAttribute("data-theme", theme);
    }

    localStorage.setItem(getThemeStorageKey(), theme);

    const messageArea = $("themeMessage");
    if (messageArea) {
        messageArea.textContent =
            "Current theme: " +
            theme.charAt(0).toUpperCase() +
            theme.slice(1);
    }
}

function toggleThemeSelector() {
    const panel = $("themeSelector");
    if (!panel) return;

    const opening = panel.style.display === "none";

    panel.style.display = opening ? "block" : "none";

    if (opening) {
        const savedTheme =
            localStorage.getItem(getThemeStorageKey()) || "main";

        selectTheme(savedTheme);
    }
}


