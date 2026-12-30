import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(17)
}

tasks.withType<Test>().configureEach {
    // The protocol's test vectors are shared with the relay and the web app.
    val vectors = layout.projectDirectory.file("../../shared/test-vectors.json")
    inputs.file(vectors)
    systemProperty("callbridge.vectors", vectors.asFile.absolutePath)
}

dependencies {
    api(libs.okhttp)
    // android.jar provides org.json on the device.
    compileOnly(libs.android.json)
    testImplementation(libs.android.json)
    testImplementation(libs.junit)
    // Runs the phone's store SQL on the host.
    testImplementation(libs.sqlite.jdbc)
}
