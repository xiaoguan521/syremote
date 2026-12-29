plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.xiaoguan521.syremote"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.xiaoguan521.syremote"
        minSdk = 26
        targetSdk = 35
        versionCode = 402
        versionName = "0.4.2"

        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a")
        }
    }

    val keystorePath = System.getenv("SYREMOTE_KEYSTORE_PATH")
    val keystorePassword = System.getenv("SYREMOTE_KEYSTORE_PASSWORD")
    val keyAliasName = System.getenv("SYREMOTE_KEY_ALIAS")
    val keyPasswordVal = System.getenv("SYREMOTE_KEY_PASSWORD")
    val hasReleaseKeystore = !keystorePath.isNullOrBlank() &&
        file(keystorePath).exists() &&
        !keystorePassword.isNullOrBlank() &&
        !keyAliasName.isNullOrBlank() &&
        !keyPasswordVal.isNullOrBlank()

    signingConfigs {
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = file(keystorePath!!)
                storePassword = keystorePassword
                keyAlias = keyAliasName
                keyPassword = keyPasswordVal
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Use fixed release keystore when configured in CI Secrets so APKs support in-place upgrades
            signingConfig = if (hasReleaseKeystore) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

val syncSharedWeb = tasks.register<Copy>("syncSharedWeb") {
    from("../../shared-web")
    into("src/main/assets/www")
}

tasks.named("preBuild") {
    dependsOn(syncSharedWeb)
}

dependencies {
    implementation(files("libs/syremote-tailscale.aar"))
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("com.google.android.material:material:1.12.0")
}
