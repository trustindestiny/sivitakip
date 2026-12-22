/* Firebase web yapılandırması. null yapılırsa ekip senkronizasyonu kapanır ve
   uygulama yalnızca bu cihazda çalışır. Bu değerler gizli değildir; verileri
   firestore.rules korur. Kurulum: FIREBASE.md */
window.SIVI_FIREBASE_CONFIG = {
    apiKey: "AIzaSyA04rd342zkqCWtu1TL__Bi_Ow-53RWEw4",
    authDomain: "sivi-takip.firebaseapp.com",
    projectId: "sivi-takip",
    storageBucket: "sivi-takip.firebasestorage.app",
    messagingSenderId: "131449890220",
    appId: "1:131449890220:web:8fcd326e2091ecdcac8609",
    // iPhone ana ekran uygulamasında Google girişi için (bkz. FIREBASE.md)
    googleClientId: "131449890220-ms4n5nfen7hcgm9lbvueg78f01i6ppub.apps.googleusercontent.com",
    redirectUri: "https://trustindestiny.github.io/sivitakip/"
};
