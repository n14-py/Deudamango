# Deuda Mango

Marketplace de deudas. Quien entra ve todas las deudas publicadas, en un orden que cambia al azar, y puede abrir cualquiera, copiar su enlace o colaborar. No hay fila ni cuentas de visitantes.

Deuda Mango no tiene relación con Mango. No pide cédula, cuenta ni clave: solo se publica la deuda. Por el momento no se aceptan nuevos deudores.

Está armado sobre Express, vistas EJS, MongoDB con Mongoose, sesiones, Passport para el administrador y subida de imágenes con Multer y Cloudinary. No usa una pasarela de pago. El aporte se transfiere al alias de esa deuda y suma cuando el administrador confirma el comprobante.

Los datos van a la base `deudamango` (o `MONGODB_DB_NAME`). Aunque `MONGODB_URI` sea el mismo cluster de Dona Paraguay, no se leen ni se modifican sus colecciones.

## Cómo se usa

1. El inicio muestra las deudas publicadas, en orden aleatorio, y un buscador. Las cifras, el aviso de actualización y los textos legales están en sus propias páginas.
2. Cada deuda tiene un enlace permanente, por ejemplo `/juanmango`. La dirección anterior `/deuda/id` redirige a ese enlace.
3. Un aporte se transfiere al alias de esa publicación y se sube el comprobante. No suma al confirmado hasta que se verifica, y el mismo comprobante no se registra dos veces.
4. Los registros nuevos de deudores están cerrados hasta que el administrador los vuelva a abrir.
5. El fondo interno no se muestra en el sitio público.
6. En el panel se muestra u oculta cada publicación, se edita el aviso de entrada y se decide si hay registros y estadísticas públicas.

## Panel

En `/admin/login`. Desde ahí se revisan comprobantes, se muestra u oculta cada deuda y se siguen registrando aportes, cancelaciones y reintegros.

El administrador se crea con `ADMIN_EMAIL` y `ADMIN_PASSWORD`. No hay pantalla de registro.

## Configuración

Copiá `.env.example` a `.env` y usá `MONGODB_URI`, `SESSION_SECRET`, Cloudinary y el correo. Si Cloudinary no está configurado, las imágenes quedan en este servidor y los comprobantes no se publican.

```bash
npm install
npm start
```

```bash
npm test
```
