# imageframe

ImageFrame is a lightweight application for creating slideshows on displays or televisions. It runs efficiently on minimal hardware, such as a Raspberry Pi, making it an ideal choice for embedded systems.

Images are displayed using [fbida](https://github.com/fcarlier/fbida), eliminating the need for a desktop environment. This allows the software to run smoothly even on low-power devices, including the Raspberry Pi Zero W.

Beyond simple image display, this application offers comprehensive slideshow management. See the [Features](#features) section for a complete overview and the [Preview](#preview) section for screenshots.

A Node.js server runs in the background, enabling remote control of the image frame through a web interface. (Though calling Node.js a "background process" might be generous - it's one of the heaviest objects in the universe!)

## Features

1. **Image Management**: Upload, organize, search, sort, and delete images with folder-based organization on a single page. Folders can be created, renamed, and deleted there; renames and deletions carry over to the slideshow settings and schedules. The library generates cached server-side thumbnails for fast browsing while full-size photos remain available for viewing and slideshows.
2. **Custom Slideshows**: Create personalized slideshows using images from multiple folders
3. **Scheduling**: Schedule specific slideshows to play during predefined timeframes, with a collapsible seven-day preview using Baden-Württemberg public holidays
4. **Remote Updates**: Update the software directly from the web interface

## Preview

| ![Home page with the current image, playback controls, and screen and device buttons](docs/screenshots/home.webp) | ![Photo library with folders and image thumbnails](docs/screenshots/photos.webp) |
|:---:|:---:|
| ![Slideshow page with player, duration, folder selection, and settings](docs/screenshots/slideshow.webp) | ![Upcoming schedule preview and saved schedules](docs/screenshots/schedule.webp) |

## Installation

Requires Node.js 20.9.0 or newer. Releases based on Debian 13 (Trixie) provide a suitable version through `apt`. Bookworm only ships Node.js 18, so install a newer release into `/usr/bin` there (the first path the systemd service searches).

Follow these steps to set up your imageframe:

### 1. Operating System Installation

Install a Debian-based Linux distribution suitable for your hardware. For Raspberry Pi devices, we recommend [Raspberry Pi OS](https://www.raspberrypi.com/software/).

**Installation Steps:**

1. Download and use the official Raspberry Pi Imager (available for Windows, macOS, and Linux)
2. The official imager simplifies headless setup configuration
3. Configure SSH, Wi-Fi, and user account during the imaging process

> [!WARNING]
> Ensure you select the correct storage device during installation to prevent data loss.

### 2. System Configuration

Connect to your device and configure the system:

```bash
# Connect via SSH (replace with your device's IP address)
ssh imageframe@192.168.1.100

# Switch to root user
sudo su

# Update the system
apt update && apt upgrade -y

# Set timezone (if not configured during imaging)
timedatectl set-timezone Region/City

# Configure passwordless sudo for convenience
visudo
```

Edit the sudoers file to uncomment this line:

```bash
%sudo ALL=(ALL:ALL) NOPASSWD:ALL
```

**Fix Hardware Acceleration (Raspberry Pi specific):**

Edit the boot configuration:

```bash
sudo nano /boot/config.txt
```

Make these changes:

```bash
# Comment out or remove this line:
dtoverlay=vc4-kms-v3d

# Add this line instead:
dtoverlay=vc4-fkms-v3d
```

Reboot after making these changes:

```bash
sudo reboot
```

### 3. Application Setup

Install dependencies and set up the imageframe application:

```bash
# Install required packages
sudo apt install fbida git npm figlet -y

# Must print v20.9.0 or newer
node --version

# Clone the repository
git clone https://github.com/zMoooooritz/imageframe ~/imageframe

# Run the setup script
cd ~/imageframe
bash scripts/setup.sh
```

## Advanced Features

### Enhanced Status Display

For users who want additional status information, a modified version of fbida is available in my [fork](https://github.com/zMoooooritz/fbida). This enhancement allows the imageframe Web UI to display advanced state information about currently displayed images.

**Note:** This feature is optional and requires manual compilation. No pre-compiled binaries are provided, so users must:

1. Compile the application for their specific hardware
2. Install the necessary dependencies
3. Replace the system fbida with the enhanced version

This modification provides a richer user experience but is not required for basic functionality. The web player detects when enhanced status reporting is unavailable and links here for setup guidance.

## Getting Started

After installation, access the web interface by navigating to your device's IP address in a web browser. From there, you can:

- Upload and organize your images
- Rotate or flip a photo in the viewer, then choose **Save orientation** to update the photo and its thumbnail. Closing the viewer or switching photos without saving leaves the file unchanged.
- Create custom slideshows
- Set up scheduling
- Monitor system status
- Update the application

Enjoy your new imageframe!

### Reverse proxies

The application accepts uploads up to 32 MiB per image. If you use a reverse proxy, set its request-body limit slightly above 32 MiB (for example, 33 MiB) to allow for multipart form overhead.

## Development

```bash
npm ci
npm run dev
```

The web UI is served on port 3000 and keeps its data in `~/imageframe`. System commands such as `sudo fbi` are only logged, not executed. A [simulator](util/fbisimulator.js) stands in for the enhanced `fbi`: the slideshow starts automatically, shows a placeholder image and reports status that follows the player controls.
