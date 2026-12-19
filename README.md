# ParikshaHub – Exam Management Platform

## About the Project

I developed ParikshaHub as a full-stack exam management platform for the Saptagiri State Recruitment Board.

The main idea behind this project is to make the complete government recruitment examination process easier to manage in one place.

While working on this project, I focused on different stages of the examination process, starting from candidate registration and fee payment to admit cards, answer sheet evaluation and final results.

I also considered some of the common problems that can happen during large examinations, such as duplicate payments, centre allocation issues, repeated notifications and system failures.

My goal was to build a system that handles these situations properly and keeps the data accurate.

## 1. Getting Started

I used Docker to make it easier to run the complete project locally.

**Requirements:**

- Docker Desktop
- Node.js
- npm
- Git

### Step 1: Clone the project

```bash
git clone https://github.com/pushpalathainagala/ParikshaHub.git
cd ParikshaHub
```

### Step 2: Start the application

Make sure Docker Desktop is running, then execute:

```bash
docker compose up --build -d
```

This starts the database, Redis, storage, backend services, workers and frontend.

### Step 3: Open the application

Once everything is running, open:

[http://localhost](http://localhost)

### Step 4: Add sample data

To test the application with sample candidates and examination details, run:

```bash
npm install
npm run build
node --import tsx scripts/seed-demo.ts
```

## 2. Login and User Roles

I included different login roles so that each type of user can access the features related to their responsibilities.

The application supports the following roles:

- **Candidate:** Can register, apply for the examination, check payment status, download admit cards and view results.
- **Admin:** Can manage candidates, payments, examination centres, admit cards and results.
- **Subject Expert:** Can manage answer keys and review candidate objections.
- **Scanning Hub Operator:** Can upload scanned answer sheets and manage scanning-related activities.
- **Recruiting Department:** Can access selection information and receive updates about changes.

For testing, I also provided quick demo login options on the sign-in page.

## 3. Main Features

### Candidate Registration and Payments

Candidates can register and submit their examination applications. I included payment handling to avoid duplicate payments, even when the payment gateway sends the same confirmation more than once.

Eligible candidates can also apply with a fee waiver.

### Examination Centre Allocation

I implemented centre allocation based on the candidate's district preferences and application time.

The allocation process also considers available seats and accessibility requirements.

### Admit Card Generation

Candidates can generate and download their admit cards.

Each admit card includes candidate details, examination centre, shift information and a QR code for verification.

### Answer Sheet Scanning and Evaluation

The platform supports uploading scanned answer sheets and processing them for evaluation.

If a sheet cannot be read automatically, it can be sent for manual review.

### Answer Key and Objections

Candidates can raise objections against the provisional answer key.

Subject experts can review objections and update the answer key when necessary. The system also handles refunds for accepted objections.

### Results and Normalisation

I implemented the scoring logic based on correct, incorrect and unanswered questions.

The platform also supports shift-wise normalisation and merit list preparation.

### Notifications

The application supports SMS and WhatsApp notifications for important updates, including admit card availability and examination results.

I also considered duplicate notifications and failed message delivery.

## 4. Technologies I Used

| Area             | Technology                      |
| ---------------- | ------------------------------- |
| Frontend         | React, Vite                     |
| Backend          | Node.js, Express.js, TypeScript |
| Database         | PostgreSQL                      |
| ORM              | Prisma                          |
| Cache            | Redis                           |
| Background Jobs  | BullMQ                          |
| Storage          | MinIO (S3-compatible)           |
| Containerisation | Docker                          |
| API              | REST APIs                       |

## 5. Running Tests

I added automated tests to check the important functionality and make sure the application handles different situations correctly.

Run the following commands:

**Run automated tests**

```bash
npm test
```

**Run all scenarios**

```bash
npm run scenario -- --scenario=all --seed=42
```

**Run a particular scenario**

```bash
npm run scenario -- --scenario=4 --seed=42
```

**Run the load test**

```bash
npm run loadtest
```

## 6. Background Workers

I used BullMQ with Redis to handle background tasks such as allocation, scoring and notifications.

These tasks run separately so that time-consuming operations do not block other application activities.

I can also run multiple worker instances when needed.

For example:

```bash
docker compose up -d --scale allocation-worker=3 --scale scoring-worker=3
```

## 7. Project Documentation

I have included additional documentation to explain the project implementation and technical decisions.

- **Solution Document:** `docs/solution.md` – Explains the requirements, architecture and important decisions I made.
- **API Documentation:** `docs/openapi.yaml` – Contains the API definitions.
- **Events and Queues:** `docs/events.md` – Explains the events, queues and retry handling.
- **Operations Document:** `docs/operations.md` – Covers deployment, scaling, monitoring and system performance.

## 8. Current Project Status

The project is currently set up to run locally using Docker.

I focused on building the main application flow, backend services, background processing and automated testing.

There are still areas that can be improved further, especially when handling very large numbers of candidates and real-world integrations.

**GitHub Repository:**
[https://github.com/pushpalathainagala/ParikshaHub](https://github.com/pushpalathainagala/ParikshaHub)

---

*This project helped me work on full-stack development, API integration, database management, background processing and handling real-world application scenarios.*
