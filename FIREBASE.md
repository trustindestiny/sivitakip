# Oda senkronizasyonu (Firebase)

Blok ve oda seçen herkes o odanın üç vakasını ortak görür ve değiştirir. **Giriş veya kod yoktur: uygulamanın adresini bilen herkes bütün odaları okuyabilir, değiştirebilir ve temizleyebilir.** Bu nedenle hasta adı, TC kimlik no veya protokol no yazılmamalıdır.

`firebase-config.js` içindeki değer `null` yapılırsa özellik kapanır ve uygulama yalnızca cihazda çalışır.

## Kurulum
1. Firebase projesinde **Firestore Database** oluşturun (production modu).
2. `firestore.rules` içeriğinin tamamını Firestore **Rules** sekmesine yapıştırıp yayınlayın.
3. Web uygulamasının `firebaseConfig` değerini `firebase-config.js` içine koyun ve `sw.js` içindeki `CACHE_NAME` sürümünü artırın.

Oda listesi değişirse hem `sync.js` içindeki `BLOCKS` hem `firestore.rules` içindeki `validCase` güncellenmelidir.

## Nasıl çalışır
- `rooms/{oda}/cases/{1..3}` açık çizelgeyi gösterir; çizelgeler altındaki `charts/{id}` belgeleridir. Yalnızca değişen hücreler yazılır.
- **Temizle** yeni bir çizelge açar; çevrimdışı bir cihazın eski hastaya ait bekleyen girişleri yeni hastaya karışmaz. Yalnızca bir önceki kayıt saklanır.
- Otomatik hesaplanan hücreler gönderilmez, her cihaz kendisi hesaplar.
- Temizleme, önceki kayda dönme ve yerelden aktarma internet gerektirir.
- Odadan çıkınca oda verisi cihazdan silinir; oda seçilmeden önceki yerel vakalar korunur.

## Bilinen sınırlar
- Aynı hücreye iki kişi yazarsa son yazılan geçerlidir; kimin yazdığı bilinmez.
- Bir saat sütunu silinirken çevrimdışı olan cihazın o çizelgedeki bekleyen girişleri bir saat kaymış görünebilir.

## firebase-sdk.min.js
Firebase JS SDK 13.5.1'in (Apache-2.0) `firebase/app` ve `firebase/firestore` parçaları, `sync.js` içinde kullanılan işlevler `window.FB` altında toplanarak esbuild ile paketlenmiştir (`--bundle --minify --format=iife --target=es2020`). İnternet yokken de açılabilmesi için depoda tutulur.
