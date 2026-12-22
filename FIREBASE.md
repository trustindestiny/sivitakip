# Ekip senkronizasyonu (Firebase)

`firebase-config.js` içindeki değer `null` iken özellik kapalıdır ve uygulama yalnızca cihazda çalışır.

## Kurulum
1. Firebase Console'da proje açın; **Authentication** bölümünde Google ile girişi etkinleştirin.
2. **Authorized domains** listesine uygulamanın alan adını ekleyin.
3. **Firestore Database** oluşturun (production modu; konum sonradan değiştirilemez).
4. `firestore.rules` içeriğini Firestore **Rules** sekmesine yapıştırın, `YONETICI@ORNEK.COM` yerine yöneticinin Google e-postasını **küçük harfle** yazıp yayınlayın. Depo herkese açık olduğu için gerçek e-postayı bu dosyaya yazmayın.
5. Web uygulamasının `firebaseConfig` değerini `firebase-config.js` içine koyun ve `sw.js` içindeki `CACHE_NAME` sürümünü artırın.
6. iPhone ana ekran uygulaması için: Google Cloud Console > **APIs & Services > Credentials** altında Firebase'in oluşturduğu Web client'ı açın, **Authorized redirect URIs** listesine uygulamanın tam adresini (`firebase-config.js` içindeki `redirectUri`, sondaki `/` dahil) ekleyin. `googleClientId` bu client'ın kimliğidir.
7. Yönetici uygulamaya girip ekip üyelerini **Ekip** penceresinden ekler.

## Nasıl çalışır
- `cases/{1..3}` açık çizelgeyi gösterir; çizelgeler `cases/{n}/charts/{id}` altındadır. Yalnızca değişen hücreler yazılır.
- **Temizle** yeni bir çizelge açar; çevrimdışı bir cihazın eski hastaya ait bekleyen girişleri yeni hastaya karışmaz. Yalnızca bir önceki kayıt saklanır.
- Otomatik hesaplanan hücreler gönderilmez, her cihaz kendisi hesaplar.
- Temizleme, önceki kayda dönme ve yerelden aktarma internet gerektirir.
- Çıkışta ekip verisi cihazdan silinir.

## Giriş yöntemi
Normalde `signInWithPopup` kullanılır. iPhone ana ekran uygulamasında SDK pencereyi yapay bir bağlantı tıklamasıyla açar ve pencere açılmazsa hata vermeden bekler. Orada bunun yerine aynı ekranda Google'a yönlendirilir; dönen kimlik belirteci `state` ve `nonce` ile doğrulanıp `signInWithCredential` ile Firebase'e verilir.

## Bilinen sınırlar
- Aynı hücreye iki kişi yazarsa son yazılan geçerlidir.
- Bir saat sütunu silinirken çevrimdışı olan cihazın o çizelgedeki bekleyen girişleri bir saat kaymış görünebilir.

## firebase-sdk.min.js
Firebase JS SDK 13.5.1'in (Apache-2.0) `firebase/app`, `firebase/auth` ve `firebase/firestore` parçaları, `sync.js` içinde kullanılan işlevler `window.FB` altında toplanarak esbuild ile paketlenmiştir (`--bundle --minify --format=iife --target=es2020`). İnternet yokken de açılabilmesi için depoda tutulur.
