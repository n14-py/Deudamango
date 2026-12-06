# Deuda Mango

Fila comunitaria para cancelar deudas de a una persona. Quien entra puede ver a quien está primero, colaborar o pedir un lugar. No hay registro ni cuentas de visitantes.

Está armado sobre la arquitectura de [Dona Paraguay](https://github.com/n14-py/donaparaguay): Express, vistas EJS, MongoDB con Mongoose, sesiones, Passport para el administrador, subida de imágenes con Multer y Cloudinary, y comprobantes revisados a mano. No usa una pasarela de pago.

Los datos van a la base `deudamango` (o `MONGODB_DB_NAME`). Aunque `MONGODB_URI` sea el mismo cluster de Dona Paraguay, no se leen ni se modifican sus colecciones.

## Cómo se usa

1. El inicio muestra a la persona en turno: número, nombre, meta, avance, alias de Mango e imagen de referencia.
2. Un aporte puede ser de Gs. 1.000, 2.000, 5.000, 10.000 o un monto propio. Se transfiere a ese alias y se sube el comprobante. Suma a la meta cuando el administrador lo confirma.
3. “Quiero publicar mi deuda” explica las condiciones, pide nombre, monto, alias y captura, y el aporte de inscripción (Gs. 2.000 al inicio) con su comprobante. La inscripción se guarda aparte de las donaciones.
4. La solicitud queda pendiente. Si se aprueba, entra al final de la fila con un número.
5. Al alcanzar la meta, el administrador registra la cancelación, el pago y el reintegro que realmente llegó. Mango no se da por garantizado.
6. El 50% de ese reintegro verificado pasa a la siguiente persona. El otro 50% queda en el fondo solidario.
7. El historial público muestra metas, aportes, cancelaciones y reintegros, sin comprobantes ni teléfonos.
8. El botón de WhatsApp abre un mensaje listo para reenviar a cinco contactos. El envío lo hace la persona.

## Panel

En `/admin/login`. Desde ahí se revisan solicitudes y comprobantes, se aprueba o rechaza, se actualizan metas, se registran aportes, cancelaciones y reintegros, se administra el fondo y se ven las estadísticas.

El administrador se crea con `ADMIN_EMAIL` y `ADMIN_PASSWORD`. No hay pantalla de registro.

## Configuración

Copiá `.env.example` a `.env` y usá las mismas variables que Dona Paraguay (`MONGODB_URI`, `SESSION_SECRET`, Cloudinary y el correo). Si Cloudinary no está configurado, las imágenes quedan en este servidor y los comprobantes no se publican.

```bash
npm install
npm start
```

```bash
npm test
```
