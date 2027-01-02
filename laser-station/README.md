LASER PROGRAM
=============

This small program runs on the PC of the laser machine. It gives the laser
software (EZCAD) the next serial number for every product. Nothing has to be
installed: it uses Windows PowerShell, which every Windows 10 / 11 PC has.

Not yet tested with a real laser machine. Do the "First test" below before you
mark good products.


1. START THE PROGRAM
--------------------
1. In the Warranty Portal open Setup > Laser PCs, and click "Download program".
   Do this on the laser PC, or copy the ZIP file to it.
2. Right-click the ZIP file > Extract All. Put the folder in a fixed place, for
   example C:\laser-station.
3. Double-click start.cmd. If Windows asks, choose "Run" (or "More info" >
   "Run anyway"). Keep the window open while you work.

The program contains a secret code for this PC. Do not send the folder to others.
Downloading it again makes a new code, and the old copy stops working.


2. SET UP EZCAD (once for every product model)
----------------------------------------------
The names are from the EZCAD2 manual. Other versions can look different.

1. Draw a text object for the serial number, and a QR code (barcode text, type
   QRCODE). Type the sample address from the laser page of the portal into the QR,
   so it gets its real size. Then set the place on the product.
2. For BOTH objects: tick "Enable variable text", click the add button, and choose
   "TCP/IP communication":

      IP address   127.0.0.1
      Port         8901
      Command      URL      for the QR code
                   SERIAL   for the plain text
      Unicode      off

3. Save the EZCAD file with the name of the product.

Two QR codes on one product: use URL for the first and URL2 for the second (the
same for SERIAL and SERIAL2). One command must not be used twice in one design.


3. MARK PRODUCTS
----------------
1. In the Warranty Portal open Create & print IDs, click "Laser" on the set, and
   send it to this PC.
2. The program shows the new set. Open the EZCAD file of that product, then press
   ENTER in the program window.
3. Place the product, check the position with F1, and mark it with F2. Every F2
   takes the next serial number.
4. Scan the QR of the finished product on the laser page of the portal. It warns
   when a number is on two products or the QR opens the wrong page.

Spoiled product: press R in the program window. The next product gets the same
number again. Throw the spoiled product away.

Wear laser safety glasses, and never put your hand under the laser.


4. FIRST TEST (on waste pieces)
-------------------------------
1. Create a set of 5 IDs for a test product that is not linked to Odoo, send it to
   this PC, and mark 3 waste pieces. Each piece must have its own number, and the
   QR and the text must be the same.
2. Press F1 a few times. The number in the program window must not change.
3. Close the program and press F2. EZCAD must not mark an old number again.
   If it does, always look at the program window before you press F2.
4. Scan all QR codes with a phone. They must open the warranty page.
5. Afterwards do not use the 5 test numbers on real products.


5. WITHOUT THIS PROGRAM
-----------------------
If the laser software has no TCP/IP text, click "Download Excel" on the laser page
of the portal and choose the text type "File": column URL for the QR code, column
SERIAL for the text. Turn "Auto reset" OFF, or EZCAD starts again with the first
number at the end of the list. Scan every finished product in the portal, because
the portal does not know which numbers were marked from a file.
